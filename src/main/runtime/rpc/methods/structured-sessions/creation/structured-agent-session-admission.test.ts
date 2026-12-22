import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NEW_CHAT_ADMISSION_CAP,
  NEW_CHAT_ADMISSION_CAP_ENV,
  NEW_CHAT_ADMISSION_CAP_FILE_ENV,
  NewChatAdmissionQueue,
  newChatAdmissionCap
} from './structured-agent-session-admission'
import { ACP_OVERFLOW_COMMAND_ENV, acpOverflowSessions } from './acp-overflow-sessions'
import { acpWrappedLaunch } from '../../../../../acp/launch/acp-launch-wrapper'
import { setStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-host'
import type { RpcContext } from '../../../core'
import { agentLaunchSurfaceFactory } from '../../agent-launch/agent-launch-surfaces'
import { createStructuredAgentSessionForWorktree } from './structured-agent-session-create'
import { startBotSession } from '../../../../../bots/bot-chat-session'
import type { Bot } from '../../../../../shared/bot-types'
import type {
  AgentSessionAttachResult,
  AgentSessionMutationResult
} from '../../../../../shared/agent-session/agent-session-wire'

vi.mock('./structured-agent-session-create', () => ({
  createStructuredAgentSessionForWorktree: vi.fn(async () => ({
    ok: true,
    value: { sessionId: 'admitted-session', fence: 1 }
  }))
}))

const POLL_MS = 100

function hostAt(live: number, cap = 20) {
  const host = { live, cap, log: vi.fn() }
  const queue = new NewChatAdmissionQueue({
    cap: () => host.cap,
    liveCount: () => host.live,
    log: host.log,
    pollMs: POLL_MS
  })
  return { host, queue }
}

describe('NewChatAdmissionQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('admits below the cap at once', async () => {
    const { host, queue } = hostAt(19)

    await expect(queue.run(async () => 'started')).resolves.toBe('started')
    expect(host.log).not.toHaveBeenCalled()
  })

  it('runs an overflowing start at the cap at once without taking a slot', async () => {
    const { host, queue } = hostAt(20)
    const overflow = vi.fn(() => true)

    await expect(queue.run(async () => 'remote', undefined, overflow)).resolves.toBe('remote')
    expect(overflow).toHaveBeenCalledOnce()
    host.live = 19
    // The overflow start held no slot, so the freed one admits the next start at once.
    await expect(queue.run(async () => 'local')).resolves.toBe('local')
  })

  it('never asks to overflow a start below the cap', async () => {
    const { queue } = hostAt(19)
    const overflow = vi.fn(() => true)

    await expect(queue.run(async () => 'local', undefined, overflow)).resolves.toBe('local')
    expect(overflow).not.toHaveBeenCalled()
  })

  it('queues a start at the cap instead of refusing or launching it', async () => {
    const { host, queue } = hostAt(20)
    const launch = vi.fn(async () => 'started')
    const settled = vi.fn()

    void queue.run(launch).then(settled, settled)
    await vi.advanceTimersByTimeAsync(POLL_MS * 5)

    expect(launch).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(host.log).toHaveBeenCalledTimes(1)
    expect(host.log.mock.calls[0][0]).toContain('20 live agent sessions at admission cap 20')
  })

  it('runs the 21st start once one of 20 live sessions frees its slot', async () => {
    const { host, queue } = hostAt(20)
    const launch = vi.fn(async () => 'started')

    const started = queue.run(launch)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(launch).not.toHaveBeenCalled()

    host.live = 19
    await vi.advanceTimersByTimeAsync(POLL_MS)

    await expect(started).resolves.toBe('started')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(host.log).toHaveBeenCalledTimes(2)
    expect(host.log.mock.calls[1][0]).toMatch(/admitted after 4\d\dms: 19 live .* cap 20/)
  })

  it('admits waiters in arrival order', async () => {
    const { host, queue } = hostAt(2, 2)
    const order: string[] = []
    const startOf = (name: string) => queue.run(async () => order.push(name))

    const all = Promise.all([startOf('a'), startOf('b'), startOf('c')])
    // A late arrival queues behind the earlier waiters even if a slot looks free.
    host.live = 1
    const late = startOf('late')
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await Promise.all([all, late])

    expect(order).toEqual(['a', 'b', 'c', 'late'])
  })

  it('holds a slot for an admitted start until its launch returns', async () => {
    const { queue } = hostAt(1, 2)
    let finishFirst!: () => void
    const first = queue.run(() => new Promise<void>((resolve) => (finishFirst = resolve)))
    const second = vi.fn(async () => {})

    void queue.run(second)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(second).not.toHaveBeenCalled()

    finishFirst()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('drops a cancelled waiter without it ever taking a slot', async () => {
    const { host, queue } = hostAt(2, 2)
    const cancelled = new AbortController()
    const cancelledLaunch = vi.fn(async () => {})
    const nextLaunch = vi.fn(async () => {})

    const waiting = queue.run(cancelledLaunch, cancelled.signal)
    const next = queue.run(nextLaunch)
    cancelled.abort()
    await expect(waiting).rejects.toThrow()

    host.live = 1
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await next
    expect(cancelledLaunch).not.toHaveBeenCalled()
    expect(nextLaunch).toHaveBeenCalledTimes(1)

    // A slot leaked by the cancelled waiter would make this start wait.
    const after = vi.fn(async () => {})
    await queue.run(after)
    expect(after).toHaveBeenCalledTimes(1)
  })

  it('frees the slot of a start whose launch fails', async () => {
    const { queue } = hostAt(1, 2)

    await expect(
      queue.run(async () => {
        throw new Error('spawn failed')
      })
    ).rejects.toThrow('spawn failed')
    await expect(queue.run(async () => 'started')).resolves.toBe('started')
  })

  /** Done residents the fake host can stop, oldest first; each stop frees one live slot. */
  function evictingHost(live: number, cap: number, done: string[]) {
    const { host } = hostAt(live, cap)
    const evictIdle = vi.fn(async () => {
      const sessionId = done.shift()
      if (!sessionId) {
        return { sessionId: null, reason: 'all 2 started resident agents hold a turn' }
      }
      host.live--
      return { sessionId, idleMs: 60_000 }
    })
    const queue = new NewChatAdmissionQueue({
      cap: () => host.cap,
      liveCount: () => host.live,
      log: host.log,
      pollMs: POLL_MS,
      evictIdle
    })
    return { host, queue, evictIdle }
  }

  it('stops a done resident at once and admits the waiting chat, logging which', async () => {
    // 2026-12-09: 56 live at cap 40, 23 working; the rest were done and chats waited 9.1 h.
    const { host, queue, evictIdle } = evictingHost(40, 40, ['done-oldest', 'done-newer'])
    const launch = vi.fn(async () => 'started')

    const started = queue.run(launch)
    await vi.advanceTimersByTimeAsync(0)

    await expect(started).resolves.toBe('started')
    expect(evictIdle).toHaveBeenCalledTimes(1)
    expect(host.live).toBe(39)
    const lines = host.log.mock.calls.map(([line]) => line)
    expect(lines[1]).toContain('evicted idle agent session done-oldest (idle 60000ms)')
    expect(lines[2]).toMatch(/new chat admitted after 0ms/)
  })

  it('stops done residents one by one until every waiting chat is admitted', async () => {
    const { host, queue, evictIdle } = evictingHost(42, 40, ['d1', 'd2', 'd3', 'd4', 'd5'])
    // A started chat is live, so it takes the slot its eviction freed.
    const launches = ['a', 'b', 'c'].map(() => vi.fn(async () => void host.live++))

    const all = Promise.all(launches.map((launch) => queue.run(launch)))
    await vi.advanceTimersByTimeAsync(0)
    await all

    // Two above the cap, then one per waiter: five stopped, three admitted, never a sixth.
    expect(evictIdle).toHaveBeenCalledTimes(5)
    expect(host.live).toBe(40)
    for (const launch of launches) {
      expect(launch).toHaveBeenCalledTimes(1)
    }
  })

  it('says once why a chat waits when every resident holds work, and retries the eviction', async () => {
    const { host, queue, evictIdle } = evictingHost(40, 40, [])
    const launch = vi.fn(async () => {})

    void queue.run(launch)
    await vi.advanceTimersByTimeAsync(12_000)

    expect(launch).not.toHaveBeenCalled()
    // The first at once, then once per 5 s retry: well inside the 60 s a chat may wait.
    expect(evictIdle).toHaveBeenCalledTimes(3)
    const waits = host.log.mock.calls.filter(([line]) => line.includes('new chat waits:'))
    expect(waits).toHaveLength(1)
    expect(waits[0][0]).toContain('all 2 started resident agents hold a turn')
  })

  it('never waits when the cap is 0', async () => {
    const { host, queue } = hostAt(999, 0)

    await expect(queue.run(async () => 'started')).resolves.toBe('started')
    expect(host.log).not.toHaveBeenCalled()
  })
})

describe('newChatAdmissionCap', () => {
  it('defaults to 40 when unset or blank', () => {
    expect(DEFAULT_NEW_CHAT_ADMISSION_CAP).toBe(40)
    expect(newChatAdmissionCap({})).toBe(40)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '  ' })).toBe(40)
  })

  it('reads a non-negative override', () => {
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '4' })).toBe(4)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '0' })).toBe(0)
  })

  it('keeps the default for a malformed override', () => {
    for (const junk of ['many', '-1', '2.5', '1e400']) {
      expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: junk })).toBe(40)
    }
  })

  describe('cap file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'admission-cap-'))
    const file = join(dir, 'cap')
    const env = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
      [NEW_CHAT_ADMISSION_CAP_FILE_ENV]: file,
      ...extra
    })

    afterEach(() => rmSync(file, { force: true }))

    it('wins over the env value and follows each edit without a restart', () => {
      const e = env({ [NEW_CHAT_ADMISSION_CAP_ENV]: '60' })
      writeFileSync(file, '25\n')
      expect(newChatAdmissionCap(e)).toBe(25)
      writeFileSync(file, '10\n')
      expect(newChatAdmissionCap(e)).toBe(10)
    })

    it('falls back to the env value when the file is missing, blank or malformed', () => {
      const e = env({ [NEW_CHAT_ADMISSION_CAP_ENV]: '60' })
      expect(newChatAdmissionCap(e)).toBe(60)
      for (const junk of ['', '  \n', 'many', '-1', '2.5']) {
        writeFileSync(file, junk)
        expect(newChatAdmissionCap(e)).toBe(60)
      }
      expect(newChatAdmissionCap(env())).toBe(40)
    })
  })
})

/** The singleton queue every start shares, over a fake host registry; the create is mocked. */
describe('new chat admission call sites', () => {
  /** The host's live chat count, the same population the queue reads through the registry. */
  let live: number
  /** Chats starting their agent again; the host counts them among its sessions too. */
  let starting: string[]
  /** Done residents the fake host stops for a waiting chat, each freeing one live slot. */
  let evictable: number
  const ADMISSION_POLL_MS = 500

  const installHost = (): void =>
    setStructuredAgentSessionHost({
      deps: { store: { getConversation: () => undefined } },
      chatSessionIds: () =>
        new Set([...Array.from({ length: live }, (_, index) => `live-${index}`), ...starting]),
      evictForAdmission: async () =>
        evictable > 0
          ? (evictable--, live--, { sessionId: 'done-resident', idleMs: 1 })
          : { sessionId: null, reason: 'no started resident agent' },
      setSessionTabVisibility: vi.fn(async () => {})
    } as unknown as StructuredAgentSessionHost)

  const runtime = {
    requireStore: () => ({ getSettings: () => ({}) }),
    ensureStructuredAgentSessionHost: async () => {}
  } as unknown as Parameters<typeof startBotSession>[0]

  const bot = (fields: Partial<Bot> = {}): Bot =>
    ({ id: 'bot-1', name: 'Bot', agent: 'claude', folderWorkspaceId: 'ws-bot', ...fields }) as Bot

  /** Like a launch's context; `exempt` marks a launch that never waits (tagged LTX). */
  const launchContext = (exempt?: true) =>
    ({
      runtime: {},
      clientCapabilities: [],
      ...(exempt ? { newChatAdmissionExempt: exempt } : {})
    }) as unknown as RpcContext & { newChatAdmissionExempt?: true }

  const admitted = (): AgentSessionMutationResult<AgentSessionAttachResult> => ({
    ok: true,
    value: {
      sessionId: 'admitted-session',
      fence: 1,
      page: {
        sessionId: 'admitted-session',
        epoch: '1',
        direction: 'tail',
        items: [],
        removedItemIds: [],
        submissions: [],
        window: { oldest: null, newest: null, nextCursor: { epoch: '1', sequence: 0 } },
        hasOlder: false,
        hasNewer: false
      },
      unconfirmedClientMessageIds: []
    }
  })

  beforeEach(() => {
    vi.useFakeTimers()
    live = 40
    starting = []
    evictable = 0
    installHost()
    vi.mocked(createStructuredAgentSessionForWorktree).mockClear()
  })

  afterEach(() => {
    setStructuredAgentSessionHost(null)
    delete process.env[NEW_CHAT_ADMISSION_CAP_ENV]
    vi.mocked(createStructuredAgentSessionForWorktree).mockImplementation(async () => admitted())
    vi.useRealTimers()
  })

  it('starts a queued automation chat at once by stopping a done resident', async () => {
    evictable = 1
    const surface = agentLaunchSurfaceFactory(launchContext())

    const launched = surface.createStructuredSession({ worktreeId: 'wt-run', agent: 'claude' })
    await vi.advanceTimersByTimeAsync(0)

    await expect(launched).resolves.toMatchObject({ sessionId: 'admitted-session' })
    expect(evictable).toBe(0)
    expect(live).toBe(39)
  })

  it('queues an automation chat launch at the cap and starts it when a slot frees', async () => {
    const surface = agentLaunchSurfaceFactory(launchContext())
    const launched = surface.createStructuredSession({ worktreeId: 'wt-run', agent: 'claude' })

    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS * 2)
    expect(createStructuredAgentSessionForWorktree).not.toHaveBeenCalled()

    live = 39
    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    await expect(launched).resolves.toMatchObject({ sessionId: 'admitted-session' })
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('queues a bot background chat at the cap and starts it when a slot frees', async () => {
    const started = startBotSession(runtime, bot(), { background: true })

    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS * 2)
    expect(createStructuredAgentSessionForWorktree).not.toHaveBeenCalled()

    live = 39
    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    await expect(started).resolves.toEqual(expect.any(String))
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('starts the bot Home Chat without waiting', async () => {
    await expect(startBotSession(runtime, bot(), { homeChat: true })).resolves.toEqual(
      expect.any(String)
    )
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('starts an LTX-tagged bot chat without waiting', async () => {
    await expect(
      startBotSession(runtime, bot({ ltx: true }), { background: true })
    ).resolves.toEqual(expect.any(String))
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('starts an LTX-tagged launch without waiting', async () => {
    const surface = agentLaunchSurfaceFactory(launchContext(true))
    await expect(
      surface.createStructuredSession({ worktreeId: 'wt-ltx', agent: 'claude' })
    ).resolves.toMatchObject({ sessionId: 'admitted-session' })
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('admits queued starts in arrival order across kinds', async () => {
    const order: string[] = []
    vi.mocked(createStructuredAgentSessionForWorktree).mockImplementation(async (args) => {
      order.push(args.worktree)
      return admitted()
    })
    const surface = agentLaunchSurfaceFactory(launchContext())
    const user = surface.createStructuredSession({ worktreeId: 'wt-user', agent: 'claude' })
    const automation = surface.createStructuredSession({
      worktreeId: 'wt-automation',
      agent: 'claude'
    })
    const botChat = startBotSession(runtime, bot(), { background: true })

    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    expect(order).toEqual([])

    live = 39
    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    await Promise.all([user, automation, botChat])
    expect(order).toEqual(['id:wt-user', 'id:wt-automation', 'id:folder:ws-bot'])
  })

  it('drops a launch aborted while queued without it ever taking a slot', async () => {
    const abort = new AbortController()
    const surface = agentLaunchSurfaceFactory(launchContext())
    const queued = surface.createStructuredSession({
      worktreeId: 'wt-cancelled',
      agent: 'claude',
      signal: abort.signal
    })
    const next = surface.createStructuredSession({ worktreeId: 'wt-next', agent: 'claude' })
    abort.abort()
    await expect(queued).rejects.toThrow()
    expect(createStructuredAgentSessionForWorktree).not.toHaveBeenCalled()

    // A slot the cancelled waiter leaked would keep `next` waiting here.
    live = 39
    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    await expect(next).resolves.toMatchObject({ sessionId: 'admitted-session' })
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('never waits when the cap is 0', async () => {
    process.env[NEW_CHAT_ADMISSION_CAP_ENV] = '0'
    live = 999
    const surface = agentLaunchSurfaceFactory(launchContext())
    await expect(
      surface.createStructuredSession({ worktreeId: 'wt-open', agent: 'claude' })
    ).resolves.toMatchObject({ sessionId: 'admitted-session' })
    await expect(startBotSession(runtime, bot(), { background: true })).resolves.toEqual(
      expect.any(String)
    )
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(2)
  })

  describe('a chat resuming its omp agent', () => {
    const SHIM = '/opt/orca/acp-sandbox-shim'
    const omp = { command: 'omp', args: ['acp'] }
    const overflowed = { command: SHIM, args: ['--', 'omp', 'acp'] }

    beforeEach(() => {
      process.env[ACP_OVERFLOW_COMMAND_ENV] = SHIM
      process.env[NEW_CHAT_ADMISSION_CAP_ENV] = '5'
      starting = ['resumed']
    })

    afterEach(() => {
      delete process.env[ACP_OVERFLOW_COMMAND_ENV]
      acpOverflowSessions.clear()
    })

    it('overflows at the cap, as after a restart, and keeps overflowing once a slot frees', () => {
      live = 5
      expect(acpWrappedLaunch('resumed', 'omp', omp, {})).toEqual(overflowed)
      expect(acpOverflowSessions.has('resumed')).toBe(true)

      live = 0
      expect(acpWrappedLaunch('resumed', 'omp', omp, {})).toEqual(overflowed)
    })

    it('runs here below the cap, its own start not counted against it', () => {
      live = 4
      expect(acpWrappedLaunch('resumed', 'omp', omp, {})).toEqual(omp)
      expect(acpOverflowSessions.has('resumed')).toBe(false)
    })

    it('keeps a pinned chat here at the cap', () => {
      live = 5
      expect(acpWrappedLaunch('resumed', 'omp', omp, { pinned: (id) => id === 'resumed' })).toEqual(
        omp
      )
      expect(acpOverflowSessions.has('resumed')).toBe(false)
    })
  })
})
