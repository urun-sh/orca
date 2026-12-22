// A message sent while this host was off Zulip (a restart) is on no event queue, so each bot reads it
// back at start. The state file keeps, per realm, the id up to which every message has been handled.
import { readFile, rename, writeFile } from 'node:fs/promises'
import * as z from 'zod'
import type { ZulipMessage } from './zulip-conversation-key'
import { ZULIP_RETRY_MAX_MS, ZULIP_RETRY_MIN_MS, zulipBackoff } from './zulip-event-queue'
import type { ZulipBotUser } from './zulip-roster'

/** Beside the credential file. */
export const ZULIP_HANDLED_FILE = 'zulip-last-handled.json'
export const ZULIP_CATCH_UP_WINDOW_MS = 30 * 60_000
// Zulip answers at most 5000 a call; a busy realm posts a few hundred in the window.
const CATCH_UP_MESSAGES = 5_000
// Above what the queues and a catch-up can both hear between them.
const CLAIMED_LIMIT = 100_000

const HandledIds = z.record(z.string(), z.number().int())

export class ZulipHandledMessages {
  private readonly claimed = new Set<string>()
  private readonly unhandled = new Map<string, number>()
  private newest: number
  private saved: number | null
  private writing: Promise<void> = Promise.resolve()

  private constructor(
    private readonly path: string,
    private readonly realm: string,
    private readonly ids: Record<string, number>,
    private catchingUp: number
  ) {
    this.saved = ids[realm] ?? null
    this.since = this.saved
    this.newest = this.saved ?? 0
  }

  /** The id an earlier run saved for this realm; null on a first start. */
  readonly since: number | null

  static async load(path: string, realm: string, bots: number): Promise<ZulipHandledMessages> {
    const text = await readFile(path, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return '{}'
      }
      throw error
    })
    return new ZulipHandledMessages(path, realm, HandledIds.parse(JSON.parse(text)), bots)
  }

  /** Runs `handle` once per bot and message id. The saved id passes a message only once `handle`
   *  resolves, so one a restart or an error cut off is read back at the next start. */
  async take(botUserId: number, messageId: number, handle: () => Promise<void>): Promise<void> {
    const key = `${botUserId}:${messageId}`
    if (this.claimed.has(key)) {
      return
    }
    this.claimed.add(key)
    if (this.claimed.size > CLAIMED_LIMIT) {
      this.claimed.delete(this.claimed.values().next().value!)
    }
    this.unhandled.set(key, messageId)
    this.newest = Math.max(this.newest, messageId)
    await handle()
    this.unhandled.delete(key)
    this.save()
  }

  /** One bot's catch-up is done. Until every bot's is, the saved id stays where the last run left it. */
  caughtUp(newest: number): void {
    this.newest = Math.max(this.newest, newest)
    this.catchingUp -= 1
    this.save()
  }

  /** Resolves once the writes so far are on disk. */
  flushed(): Promise<void> {
    return this.writing
  }

  private save(): void {
    this.writing = this.writing
      .then(async () => {
        const id = this.unhandled.size ? Math.min(...this.unhandled.values()) - 1 : this.newest
        if (this.catchingUp > 0 || id <= (this.saved ?? 0)) {
          return
        }
        this.ids[this.realm] = id
        await writeFile(`${this.path}.tmp`, JSON.stringify(this.ids), { mode: 0o600 })
        await rename(`${this.path}.tmp`, this.path)
        this.saved = id
      })
      .catch((error: unknown) => console.warn('[zulip] could not save the handled id', error))
  }
}

export type ZulipMissedMessage = { message: ZulipMessage; flags: string[] }

/** What a bot would have heard since `since`, within the window, oldest first: what it received and
 *  every public channel's messages, as its queue hears them. */
export async function missedZulipMessages(
  user: ZulipBotUser,
  since: number | null,
  signal: AbortSignal
): Promise<{ newest: number; missed: ZulipMissedMessage[] }> {
  const cutoff = (Date.now() - ZULIP_CATCH_UP_WINDOW_MS) / 1000
  const wanted = (message: ZulipMessage): boolean =>
    message.id > (since ?? 0) && message.timestamp >= cutoff
  const found = new Map<number, ZulipMissedMessage>()
  let newest = 0
  for (const narrow of [[], [{ operator: 'channels', operand: 'public' }]]) {
    const { messages, found_oldest } = await user.api.call<{
      messages: (ZulipMessage & { flags?: string[] })[]
      found_oldest: boolean
    }>(
      'GET',
      '/messages',
      {
        anchor: 'newest',
        num_before: CATCH_UP_MESSAGES,
        num_after: 0,
        apply_markdown: false,
        narrow
      },
      signal
    )
    if (!found_oldest && messages[0] && wanted(messages[0])) {
      console.warn(
        `[zulip] ${user.fullName} missed more than one read; older ones are not answered`
      )
    }
    for (const message of messages) {
      newest = Math.max(newest, message.id)
      if (wanted(message)) {
        found.set(message.id, { message, flags: message.flags ?? [] })
      }
    }
  }
  return { newest, missed: [...found.values()].sort((a, b) => a.message.id - b.message.id) }
}

/** Takes what `user` missed, oldest first, as its queue would have; a failed read is tried again. */
export async function catchUpZulipBot(
  user: ZulipBotUser,
  handled: ZulipHandledMessages,
  signal: AbortSignal,
  take: (message: ZulipMessage, flags: string[], missed: { followUps: boolean }) => Promise<void>
): Promise<void> {
  for (let delay = ZULIP_RETRY_MIN_MS; !signal.aborted;) {
    try {
      const { newest, missed } = await missedZulipMessages(user, handled.since, signal)
      for (const { message, flags } of missed) {
        await take(message, flags, { followUps: handled.since !== null })
      }
      handled.caughtUp(newest)
      return
    } catch (error) {
      if (signal.aborted) {
        return
      }
      console.warn(`[zulip] could not read what ${user.fullName} missed; trying again`, error)
      await zulipBackoff(delay, signal)
      delay = Math.min(delay * 2, ZULIP_RETRY_MAX_MS)
    }
  }
}
