// Bridge tokens: a browser call waits on one, and the bot's urun-live extension spends it once, over
// loopback, to open the other end of the pipe.
import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { WebSocket } from 'ws'

export const VOICE_BRIDGE_TTL_MS = 30_000
export const VOICE_BRIDGE_PATH_PREFIX = '/voice/bridge/'
const BRIDGE_PATH = /^\/voice\/bridge\/([\w-]{43})$/
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

type Pending = { expiresAt: number | null; pair: (ws: WebSocket | null) => void }

export type VoiceBridgeMint = {
  token: string
  /** The extension's socket; null when it did not come within the TTL after `arm`, or the call
   *  cancelled. */
  paired: Promise<WebSocket | null>
  /** Starts the TTL: called once the bot's chat has taken the bridge command, so a command that
   *  waited in the chat's queue still finds its token. */
  arm: () => void
  cancel: () => void
}

/** Straight from this host: tailscale serve (browser traffic) also arrives on loopback, but always
 *  adds x-forwarded-for, which the extension's own connect never sends. */
export function directLoopback(request: IncomingMessage): boolean {
  return (
    LOOPBACK.has(request.socket.remoteAddress ?? '') &&
    request.headers['x-forwarded-for'] === undefined
  )
}

export class VoiceBridges {
  private readonly pending = new Map<string, Pending>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = VOICE_BRIDGE_TTL_MS
  ) {}

  /** A token with no deadline until `arm`; the caller cancels it when the call goes away first. */
  mint(): VoiceBridgeMint {
    const token = randomBytes(32).toString('base64url')
    const { promise, resolve } = Promise.withResolvers<WebSocket | null>()
    let timer: NodeJS.Timeout | undefined
    const settle = (ws: WebSocket | null): void => {
      clearTimeout(timer)
      this.pending.delete(token)
      resolve(ws)
    }
    const entry: Pending = { expiresAt: null, pair: settle }
    const arm = (): void => {
      if (entry.expiresAt !== null || !this.pending.has(token)) {
        return
      }
      entry.expiresAt = this.now() + this.ttlMs
      timer = setTimeout(() => settle(null), this.ttlMs)
      timer.unref()
    }
    this.pending.set(token, entry)
    return { token, paired: promise, arm, cancel: () => settle(null) }
  }

  /** Spends the request's token: only a direct loopback request with a live, unspent token gets the
   *  call's pairing; a refused request spends nothing. */
  claim(request: IncomingMessage): ((ws: WebSocket) => void) | null {
    const token = BRIDGE_PATH.exec(new URL(request.url ?? '/', 'http://voice').pathname)?.[1]
    const entry = token ? this.pending.get(token) : undefined
    if (!token || !entry || !directLoopback(request)) {
      return null
    }
    if (entry.expiresAt !== null && entry.expiresAt <= this.now()) {
      entry.pair(null)
      return null
    }
    this.pending.delete(token)
    return entry.pair
  }
}
