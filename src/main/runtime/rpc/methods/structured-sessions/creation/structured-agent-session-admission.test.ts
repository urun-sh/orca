import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NEW_CHAT_ADMISSION_CAP,
  NEW_CHAT_ADMISSION_CAP_ENV,
  NewChatAdmissionQueue,
  newChatAdmissionCap
} from './structured-agent-session-admission'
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

  it('never waits when the cap is 0', async () => {
    const { host, queue } = hostAt(999, 0)

    await expect(queue.run(async () => 'started')).resolves.toBe('started')
    expect(host.log).not.toHaveBeenCalled()
  })
})

describe('newChatAdmissionCap', () => {
  it('defaults to 20 when unset or blank', () => {
    expect(DEFAULT_NEW_CHAT_ADMISSION_CAP).toBe(20)
    expect(newChatAdmissionCap({})).toBe(20)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '  ' })).toBe(20)
  })

  it('reads a non-negative override', () => {
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '4' })).toBe(4)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '0' })).toBe(0)
  })

  it('keeps the default for a malformed override', () => {
    for (const junk of ['many', '-1', '2.5', '1e400']) {
      expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: junk })).toBe(20)
    }
  })
})

/** The singleton queue every start shares, over a fake host registry; the create is mocked. */
describe('new chat admission call sites', () => {
  /** The host's live chat count, the same population the queue reads through the registry. */
  let live: number
  const ADMISSION_POLL_MS = 500

  const installHost = (): void =>
    setStructuredAgentSessionHost({
      deps: { store: { getConversation: () => undefined } },
      chatSessionCount: () => live,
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
    live = 20
    installHost()
    vi.mocked(createStructuredAgentSessionForWorktree).mockClear()
  })

  afterEach(() => {
    setStructuredAgentSessionHost(null)
    delete process.env[NEW_CHAT_ADMISSION_CAP_ENV]
    vi.mocked(createStructuredAgentSessionForWorktree).mockImplementation(async () => admitted())
    vi.useRealTimers()
  })

  it('queues an automation chat launch at the cap and starts it when a slot frees', async () => {
    const surface = agentLaunchSurfaceFactory(launchContext())
    const launched = surface.createStructuredSession({ worktreeId: 'wt-run', agent: 'claude' })

    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS * 2)
    expect(createStructuredAgentSessionForWorktree).not.toHaveBeenCalled()

    live = 19
    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS)
    await expect(launched).resolves.toMatchObject({ sessionId: 'admitted-session' })
    expect(createStructuredAgentSessionForWorktree).toHaveBeenCalledTimes(1)
  })

  it('queues a bot background chat at the cap and starts it when a slot frees', async () => {
    const started = startBotSession(runtime, bot(), { background: true })

    await vi.advanceTimersByTimeAsync(ADMISSION_POLL_MS * 2)
    expect(createStructuredAgentSessionForWorktree).not.toHaveBeenCalled()

    live = 19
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

    live = 19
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
    live = 19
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
})
