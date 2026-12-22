import { withPhaseSpan } from '../../../../../observability/phase-span'
import {
  abortSignalReason,
  throwIfSignalAborted
} from '../../../../../../shared/concurrency/abort-signal-reason'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  ACP_OVERFLOW_AGENTS,
  acpOverflowCommand,
  acpOverflowSessions
} from './acp-overflow-sessions'
import type { StructuredAgentSessionAdmissionEviction } from '../../../../../native-chat/agent-session-wire/termination/structured-agent-session-idle-sweep'
import { readFileSync } from 'node:fs'

/** Total live chat sessions the host runs before new chats wait for a free slot. */
export const DEFAULT_NEW_CHAT_ADMISSION_CAP = 40
/** 0 disables the limit; unset keeps the default. */
export const NEW_CHAT_ADMISSION_CAP_ENV = 'ORCA_ACP_ADMISSION_CAP'
/** No event marks a slot freeing (exit, close, idle sleep), so waiters re-read the count. */
const NEW_CHAT_ADMISSION_POLL_MS = 500
/** A waiting new chat stops a finished resident however recently it finished: the owner's rule
 *  of 2026-12-09 (item 3875) is that done chats, oldest first, give way so no chat waits on them. */
export const NEW_CHAT_ADMISSION_EVICT_IDLE_MS = 0
/** After an eviction that freed nothing, the next waits this long; held agents are re-read then. */
const NEW_CHAT_ADMISSION_EVICT_RETRY_MS = 5_000

/** A file holding the cap, read on every decision: changing it moves the cap with no restart (a
 *  mounted ConfigMap key reaches the pod in about a minute). It wins over the env value; a missing,
 *  blank or malformed file is ignored, so the env value (or the default) still applies. */
export const NEW_CHAT_ADMISSION_CAP_FILE_ENV = 'ORCA_ACP_ADMISSION_CAP_FILE'

function parseCap(raw: string | undefined): number | null {
  const text = raw?.trim()
  if (!text) {
    return null
  }
  const cap = Number(text)
  return Number.isSafeInteger(cap) && cap >= 0 ? cap : null
}

export function newChatAdmissionCap(env: NodeJS.ProcessEnv = process.env): number {
  const file = env[NEW_CHAT_ADMISSION_CAP_FILE_ENV]?.trim()
  if (file) {
    try {
      const fromFile = parseCap(readFileSync(file, 'utf8'))
      if (fromFile !== null) {
        return fromFile
      }
    } catch {
      // Unreadable: fall through to the env value.
    }
  }
  return parseCap(env[NEW_CHAT_ADMISSION_CAP_ENV]) ?? DEFAULT_NEW_CHAT_ADMISSION_CAP
}

/**
 * FIFO admission for new chats: a start above the cap waits for a free slot, never a refusal.
 * The count is live provider children plus in-flight starts, the same population the idle-exit
 * census reports. An admitted start also holds a slot until its create returns, so a slot that
 * frees admits one waiter, not every waiter, before the host counts the new start. While chats
 * wait, the queue stops one idle resident at a time (`evictIdle`), so finished chats never hold
 * a slot a new one is waiting for.
 */
export class NewChatAdmissionQueue {
  /** Each admits its waiting start; FIFO. */
  private readonly waiters: (() => void)[] = []
  private admittedStarting = 0
  private poll: NodeJS.Timeout | null = null
  private evicting = false
  private evictAfter = 0
  /** The last wait reason logged, so a re-read that changes nothing logs nothing. */
  private waitReason: string | null = null

  constructor(
    private readonly deps: {
      cap: () => number
      /** Live chat sessions, `exclude` (a chat starting again) not among them. */
      liveCount: (exclude?: string) => number
      log?: (line: string) => void
      now?: () => number
      pollMs?: number
      /** Stops the longest-idle resident with no open work, or says why every one stays. */
      evictIdle?: () => Promise<StructuredAgentSessionAdmissionEviction>
    }
  ) {}

  /** Runs `start` once a slot is free; a cancelled wait rejects with the signal's reason. A start
   *  that `overflow` accepts when it would wait runs at once and holds no slot. */
  async run<T>(
    start: () => Promise<T>,
    signal?: AbortSignal,
    overflow?: () => boolean
  ): Promise<T> {
    throwIfSignalAborted(signal)
    if ((this.waiters.length > 0 || !this.hasFreeSlot()) && overflow?.()) {
      this.log(
        `new chat overflows: ${this.liveCount()} live agent sessions at admission cap ${this.deps.cap()}`
      )
      return start()
    }
    await withPhaseSpan('agent_session.admission', () => this.admit(signal))
    try {
      // The wait can end before the start does; never launch one the caller already cancelled.
      throwIfSignalAborted(signal)
      return await start()
    } finally {
      this.admittedStarting--
      this.pump()
    }
  }

  /** A chat whose agent starts again never waits; it overflows when a new chat would wait and
   *  `overflow` accepts. Its own start is not counted against the cap. */
  resumeOverflows(sessionId: string, overflow: () => boolean): boolean {
    if ((this.waiters.length === 0 && this.hasFreeSlot(sessionId)) || !overflow()) {
      return false
    }
    this.log(
      `resumed chat overflows: ${this.liveCount(sessionId)} live agent sessions at admission cap ${this.deps.cap()}`
    )
    return true
  }

  private admit(signal?: AbortSignal): Promise<void> {
    throwIfSignalAborted(signal)
    if (this.waiters.length === 0 && this.hasFreeSlot()) {
      this.admittedStarting++
      return Promise.resolve()
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const queuedAt = this.now()
    const onAbort = (): void => {
      const index = this.waiters.indexOf(waiter)
      if (index === -1) {
        return
      }
      this.waiters.splice(index, 1)
      this.log(`new chat left the admission queue after ${this.now() - queuedAt}ms`)
      this.pump()
      reject(abortSignalReason(signal!))
    }
    const waiter = (): void => {
      signal?.removeEventListener('abort', onAbort)
      this.log(
        `new chat admitted after ${this.now() - queuedAt}ms: ${this.liveCount()} live agent sessions, admission cap ${this.deps.cap()}`
      )
      this.admittedStarting++
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    this.waiters.push(waiter)
    this.log(
      `new chat queued: ${this.liveCount()} live agent sessions at admission cap ${this.deps.cap()}, ${this.waiters.length} waiting`
    )
    // An abort between the entry check and the listener fires no event, and would strand the waiter.
    if (signal?.aborted) {
      onAbort()
    } else {
      this.pump()
    }
    return promise
  }

  private pump(): void {
    while (this.waiters.length > 0 && this.hasFreeSlot()) {
      this.waiters.shift()!()
    }
    if (this.waiters.length === 0) {
      this.waitReason = null
      if (this.poll) {
        clearInterval(this.poll)
        this.poll = null
      }
      return
    }
    this.evictForWaiter()
    if (!this.poll) {
      this.poll = setInterval(() => this.pump(), this.deps.pollMs ?? NEW_CHAT_ADMISSION_POLL_MS)
      this.poll.unref?.()
    }
  }

  /** A chat waits at the cap: stop one idle resident. One eviction runs at a time, and after one
   *  that freed nothing the next waits for the retry delay; a freed slot admits on the next pump. */
  private evictForWaiter(): void {
    const evictIdle = this.deps.evictIdle
    if (!evictIdle || this.evicting || this.now() < this.evictAfter) {
      return
    }
    this.evicting = true
    void evictIdle()
      .then(
        (outcome) => {
          if (outcome.sessionId === null) {
            this.evictAfter = this.now() + NEW_CHAT_ADMISSION_EVICT_RETRY_MS
            this.logWait(outcome.reason)
            return
          }
          this.waitReason = null
          this.log(
            `new chat admission evicted idle agent session ${outcome.sessionId} (idle ${outcome.idleMs}ms): ${this.liveCount()} live agent sessions, admission cap ${this.deps.cap()}, ${this.waiters.length} waiting`
          )
        },
        (error: unknown) => {
          this.evictAfter = this.now() + NEW_CHAT_ADMISSION_EVICT_RETRY_MS
          this.logWait(`evicting an idle agent session failed: ${String(error)}`)
        }
      )
      .finally(() => {
        this.evicting = false
        this.pump()
      })
  }

  private logWait(reason: string): void {
    if (reason === this.waitReason) {
      return
    }
    this.waitReason = reason
    this.log(
      `new chat waits: ${reason}; ${this.liveCount()} live agent sessions at admission cap ${this.deps.cap()}, ${this.waiters.length} waiting`
    )
  }

  private hasFreeSlot(exclude?: string): boolean {
    const cap = this.deps.cap()
    return cap === 0 || this.liveCount(exclude) < cap
  }

  private liveCount(exclude?: string): number {
    return this.deps.liveCount(exclude) + this.admittedStarting
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private log(line: string): void {
    ;(this.deps.log ?? console.warn)(`[agent-session] ${line}`)
  }
}

const newChatAdmissionQueue = new NewChatAdmissionQueue({
  cap: () => newChatAdmissionCap(),
  liveCount: (exclude) => {
    const host = getStructuredAgentSessionHost()
    if (!host) {
      return 0
    }
    let live = 0
    for (const id of host.chatSessionIds()) {
      if (id !== exclude && !acpOverflowSessions.has(id)) {
        live++
      }
    }
    return live
  },
  evictIdle: async () =>
    (await getStructuredAgentSessionHost()?.evictForAdmission(
      NEW_CHAT_ADMISSION_EVICT_IDLE_MS
    )) ?? {
      sessionId: null,
      reason: 'no agent session host'
    }
})

/** Starts a new chat once the host has a free slot. A create that replays or retries an existing
 *  chat is never a new admission, so it runs at once, and so does a start exempt from the cap: the
 *  bot's own Home Chat, or a chat whose bot or automation is tagged LTX. */
export function withNewChatAdmission<T>(
  args: {
    sessionId?: string
    signals?: readonly (AbortSignal | undefined)[]
    /** Set when the start never waits: a Home Chat, or the bot or its automation is tagged LTX. */
    exempt?: true
    /** The chat's agent; with ORCA_ACP_OVERFLOW_COMMAND set, an omp chat that would wait overflows. */
    agent?: string
  },
  start: () => Promise<T>
): Promise<T> {
  if (args.exempt) {
    return start()
  }
  // Not a new start: the chat may already hold a slot, so waiting could wait on itself, and marking
  // it overflow would uncount a running local agent. A spawn it causes is decided at launch.
  if (
    args.sessionId &&
    getStructuredAgentSessionHost()?.deps.store.getConversation(args.sessionId)
  ) {
    return start()
  }
  const signals = (args.signals ?? []).filter(
    (signal): signal is AbortSignal => signal !== undefined
  )
  const signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
  const { sessionId, agent } = args
  const overflow =
    sessionId && agent && ACP_OVERFLOW_AGENTS.has(agent) && acpOverflowCommand()
      ? () => {
          acpOverflowSessions.add(sessionId)
          return true
        }
      : undefined
  return newChatAdmissionQueue.run(start, signal, overflow)
}

/** The overflow command an omp chat resuming its agent launches under: set when the cap is full or
 *  new chats wait, unless the chat is `pinned` to this host. An overflowed chat stays overflowed. */
export function acpResumeOverflowCommand(
  sessionId: string,
  agent: string,
  pinned?: (sessionId: string) => boolean
): string | null {
  const command = acpOverflowCommand()
  if (!command || !ACP_OVERFLOW_AGENTS.has(agent)) {
    return null
  }
  const overflows = newChatAdmissionQueue.resumeOverflows(sessionId, () => {
    if (pinned?.(sessionId)) {
      return false
    }
    acpOverflowSessions.add(sessionId)
    return true
  })
  return overflows ? command : null
}
