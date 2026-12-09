// Keeping a voice call's caller socket alive, and logging how each live call ended.
import type { RawData, WebSocket } from 'ws'

// A quiet call (bot thinking, caller muted) crosses tailscale serve, authz and phone networks: a
// ping keeps each hop from idling it out, and a caller who misses three is gone, so the bot hangs up.
const KEEPALIVE_MS = 20_000
const KEEPALIVE_MISSES = 3

export function keepAlive(ws: WebSocket, intervalMs = KEEPALIVE_MS): void {
  let missed = 0
  ws.on('pong', () => {
    missed = 0
  })
  const timer = setInterval(() => {
    if (missed >= KEEPALIVE_MISSES) {
      ws.terminate()
      return
    }
    missed += 1
    ws.ping()
  }, intervalMs)
  ws.once('close', () => clearInterval(timer))
}

export function parseBridgeFrame(data: RawData): Record<string, unknown> | null {
  try {
    const frame: unknown = JSON.parse(String(data))
    return typeof frame === 'object' && frame !== null ? (frame as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/** Logs how a live call ended (who closed first, the close code, the bot's reason). A bot leg that
 *  drops without its own `ended` still tells the caller why, before the call socket closes. */
export function watchLiveCall(
  call: { label: string; botName: string; liveAt: number },
  browser: WebSocket,
  bridge: WebSocket
): void {
  let reason: string | null = null
  bridge.on('message', (data, isBinary) => {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type === 'ended') {
      reason = typeof frame.reason === 'string' ? frame.reason : ''
    }
  })
  let logged = false
  const closed = (side: string) => (code: number, why: Buffer) => {
    if (side === 'bot' && reason === null && browser.readyState === browser.OPEN) {
      reason = `${call.botName}'s agent left the call (code ${code}${why.length ? ` ${why}` : ''})`
      browser.send(JSON.stringify({ type: 'ended', reason }))
    }
    if (logged) {
      return
    }
    logged = true
    const seconds = ((Date.now() - call.liveAt) / 1000).toFixed(1)
    const said = reason ? `: ${reason}` : ''
    console.warn(
      `[voice] ${call.label} ended after ${seconds} s, ${side} closed (${code} ${why})${said}`
    )
  }
  browser.once('close', closed('caller'))
  bridge.once('close', closed('bot'))
}
