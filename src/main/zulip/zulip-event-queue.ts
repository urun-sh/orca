// One bot's Zulip event queue: registered, long-polled, and registered again when Zulip drops it.
import { ZULIP_POLL_DEADLINE_MS, ZULIP_TIMEOUT, ZulipError } from './zulip-api'
import type { ZulipMessage } from './zulip-conversation-key'
import type { ZulipBotUser } from './zulip-roster'

export const ZULIP_RETRY_MIN_MS = 2_000
export const ZULIP_RETRY_MAX_MS = 60_000

/** Waits `ms`, or less when the signal aborts first. */
export async function zulipBackoff(ms: number, signal: AbortSignal): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  const timer = setTimeout(resolve, ms)
  const stop = () => {
    clearTimeout(timer)
    resolve()
  }
  signal.addEventListener('abort', stop, { once: true })
  await promise
  signal.removeEventListener('abort', stop)
}

type ZulipEvent = { id: number; type: string; message?: ZulipMessage; flags?: string[] }

/** Every message the bot can see (all public channels, its DMs) until the signal aborts.
 *  `onRegistered` runs once, when the first queue is there: what came before it is on no queue. */
export async function listenToZulipQueue(
  user: ZulipBotUser,
  signal: AbortSignal,
  onMessage: (message: ZulipMessage, flags: string[]) => void,
  onRegistered: () => void
): Promise<void> {
  let queue: { id: string; last: number } | null = null
  let registeredOnce = false
  let delay = ZULIP_RETRY_MIN_MS
  while (!signal.aborted) {
    try {
      if (!queue) {
        const registered = await user.api.call<{ queue_id: string; last_event_id: number }>(
          'POST',
          '/register',
          { event_types: ['message'], all_public_streams: true, apply_markdown: false },
          signal
        )
        queue = { id: registered.queue_id, last: registered.last_event_id }
        if (!registeredOnce) {
          registeredOnce = true
          onRegistered()
        }
      }
      const { events } = await user.api.call<{ events: ZulipEvent[] }>(
        'GET',
        '/events',
        { queue_id: queue.id, last_event_id: queue.last },
        signal,
        ZULIP_POLL_DEADLINE_MS
      )
      delay = ZULIP_RETRY_MIN_MS
      for (const event of events) {
        queue.last = Math.max(queue.last, event.id)
        if (event.type === 'message' && event.message) {
          onMessage(event.message, event.flags ?? [])
        }
      }
    } catch (error) {
      if (signal.aborted) {
        return
      }
      // A queue Zulip let go (idle, or a restart) is registered again; anything else waits first.
      if (error instanceof ZulipError && error.code === 'BAD_EVENT_QUEUE_ID') {
        queue = null
        continue
      }
      // A poll past its deadline sat on a dead socket: the same queue is polled again on a new one.
      if (error instanceof ZulipError && error.code === ZULIP_TIMEOUT) {
        console.warn(`[zulip] ${user.fullName}'s poll timed out; reconnecting`)
      } else {
        console.warn(`[zulip] ${user.fullName}'s queue failed; trying again`, error)
      }
      await zulipBackoff(delay, signal)
      delay = Math.min(delay * 2, ZULIP_RETRY_MAX_MS)
    }
  }
}
