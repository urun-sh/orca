// Single-use voice links: a bot's turn mints one for the person it answers, in that conversation;
// the page's socket claims it once, before it expires. The token is the only credential.
import { randomBytes } from 'node:crypto'
import type { ConnectorAsker } from '../../shared/connector-asker-contract'
import type { ConversationKey } from '../external-conversations/external-conversation-types'

export const VOICE_LINK_TTL_MS = 10 * 60_000

/** Whom a voice call speaks for, and where every spoken request reaches the bot. */
export type VoiceGrant = {
  botName: string
  target: VoiceTarget
}

export type VoiceTarget =
  /** The Slack conversation the link was minted in, as the person the minting turn answered. */
  | {
      kind: 'conversation'
      /** The bot's chat linked to the conversation. */
      sessionId: string
      conversation: ConversationKey
      asker: Omit<ConnectorAsker, 'text'>
    }
  /** The bot's Chat, from the uRun admin panel; `by` is the signed-in admin it names. */
  | { kind: 'chat'; botId: string; by: string }

export type VoiceLinkRefusal = 'unknown' | 'expired' | 'used'

type Entry = { grant: VoiceGrant; expiresAt: number; used: boolean }

export class VoiceLinks {
  private readonly entries = new Map<string, Entry>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = VOICE_LINK_TTL_MS
  ) {}

  mint(grant: VoiceGrant): { token: string; expiresAt: number } {
    const now = this.now()
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) {
        this.entries.delete(token)
      }
    }
    const token = randomBytes(32).toString('base64url')
    const expiresAt = now + this.ttlMs
    this.entries.set(token, { grant, expiresAt, used: false })
    return { token, expiresAt }
  }

  /** Whether the link would open now, without spending it (the page itself, before its socket). */
  peek(token: string): { grant: VoiceGrant } | { refused: VoiceLinkRefusal } {
    const entry = this.entries.get(token)
    if (!entry) {
      return { refused: 'unknown' }
    }
    if (entry.used) {
      return { refused: 'used' }
    }
    return entry.expiresAt <= this.now() ? { refused: 'expired' } : { grant: entry.grant }
  }

  /** Spends the link: only the first claim before it expires gets the grant. */
  claim(token: string): { grant: VoiceGrant } | { refused: VoiceLinkRefusal } {
    const peeked = this.peek(token)
    const entry = this.entries.get(token)
    if (entry && 'grant' in peeked) {
      entry.used = true
    }
    return peeked
  }
}
