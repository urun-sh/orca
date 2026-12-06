import {
  abortSignalReason,
  throwIfSignalAborted
} from '../../../../../../shared/concurrency/abort-signal-reason'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'

/** Total live chat sessions the host runs before new chats wait for a free slot. */
export const DEFAULT_NEW_CHAT_ADMISSION_CAP = 40
/** 0 disables the limit; unset keeps the default. */
export const NEW_CHAT_ADMISSION_CAP_ENV = 'ORCA_ACP_ADMISSION_CAP'
/** No event marks a slot freeing (exit, close, idle sleep), so waiters re-read the count. */
const NEW_CHAT_ADMISSION_POLL_MS = 500

export function newChatAdmissionCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[NEW_CHAT_ADMISSION_CAP_ENV]?.trim()
  if (!raw) {
    return DEFAULT_NEW_CHAT_ADMISSION_CAP
  }
  const cap = Number(raw)
  return Number.isSafeInteger(cap) && cap >= 0 ? cap : DEFAULT_NEW_CHAT_ADMISSION_CAP
}

/**
 * FIFO admission for new chats: a start above the cap waits for a free slot, never a refusal.
 * The count is live provider children plus in-flight starts, the same population the idle-exit
 * census reports. An admitted start also holds a slot until its create returns, so a slot that
 * frees admits one waiter, not every waiter, before the host counts the new start.
 */
export class NewChatAdmissionQueue {
  /** Each admits its waiting start; FIFO. */
  private readonly waiters: (() => void)[] = []
  private admittedStarting = 0
  private poll: NodeJS.Timeout | null = null

  constructor(
    private readonly deps: {
      cap: () => number
      liveCount: () => number
      log?: (line: string) => void
      now?: () => number
      pollMs?: number
    }
  ) {}

  /** Runs `start` once a slot is free; a cancelled wait rejects with the signal's reason. */
  async run<T>(start: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    await this.admit(signal)
    try {
      // The wait can end before the start does; never launch one the caller already cancelled.
      throwIfSignalAborted(signal)
      return await start()
    } finally {
      this.admittedStarting--
      this.pump()
    }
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
      if (this.poll) {
        clearInterval(this.poll)
        this.poll = null
      }
    } else if (!this.poll) {
      this.poll = setInterval(() => this.pump(), this.deps.pollMs ?? NEW_CHAT_ADMISSION_POLL_MS)
      this.poll.unref?.()
    }
  }

  private hasFreeSlot(): boolean {
    const cap = this.deps.cap()
    return cap === 0 || this.liveCount() < cap
  }

  private liveCount(): number {
    return this.deps.liveCount() + this.admittedStarting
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
  liveCount: () => getStructuredAgentSessionHost()?.chatSessionCount() ?? 0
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
  },
  start: () => Promise<T>
): Promise<T> {
  if (args.exempt) {
    return start()
  }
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
  return newChatAdmissionQueue.run(start, signal)
}
