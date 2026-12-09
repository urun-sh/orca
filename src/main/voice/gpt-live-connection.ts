// One uRun GPT-Live session over a WebSocket. The key goes in the upgrade's Authorization header
// on this host only; a browser could not set it, and it never leaves the host.
import WebSocket from 'ws'
import {
  GPT_LIVE_SESSIONS_PATH,
  gptLiveSessionClose,
  gptLiveSessionStart,
  parseGptLiveEvent,
  type GptLiveServerEvent
} from './gpt-live-protocol'

// The hub drops a socket whose first frame is late; waiting in its voice queue is separate.
const START_TIMEOUT_MS = 90_000

export type GptLiveConnectOptions = {
  baseUrl: string
  apiKey: string
  instructions: string
  onEvent: (event: GptLiveServerEvent) => void
  onClose: (code: number, reason: string) => void
}

export type GptLiveSession = {
  send: (frame: string) => void
  close: () => void
}

export function gptLiveSessionsUrl(baseUrl: string): string {
  const url = new URL(GPT_LIVE_SESSIONS_PATH, baseUrl)
  url.protocol = url.protocol === 'http:' ? 'ws:' : 'wss:'
  return url.toString()
}

/** Resolves once the hub answers `session.started`; events before that are the start's own. */
export function connectGptLive(options: GptLiveConnectOptions): Promise<GptLiveSession> {
  const socket = new WebSocket(gptLiveSessionsUrl(options.baseUrl), {
    headers: { Authorization: `Bearer ${options.apiKey}` }
  })
  const { promise, resolve, reject } = Promise.withResolvers<GptLiveSession>()
  let started = false
  const timer = setTimeout(() => {
    reject(new Error(`uRun Live did not start within ${START_TIMEOUT_MS / 1000}s`))
    socket.terminate()
  }, START_TIMEOUT_MS)
  const session: GptLiveSession = {
    send: (frame) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(frame)
      }
    },
    close: () => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(gptLiveSessionClose())
        socket.close(1000, 'client_close')
      }
    }
  }
  socket.on('open', () => socket.send(gptLiveSessionStart(options.instructions)))
  socket.on('message', (data) => {
    const event = parseGptLiveEvent(data.toString())
    if (!event) {
      return
    }
    if (started) {
      options.onEvent(event)
      return
    }
    if (event.type === 'session.started') {
      started = true
      clearTimeout(timer)
      resolve(session)
    } else if (event.type === 'error' || event.type === 'session.closed') {
      clearTimeout(timer)
      const why = event.type === 'error' ? `${event.code} ${event.message}` : event.reason
      reject(new Error(`uRun Live refused the session: ${why}`))
      socket.close()
    }
  })
  // The close that follows carries the code; a failed upgrade reports through it.
  socket.on('error', () => {})
  socket.on('close', (code, reason) => {
    clearTimeout(timer)
    if (started) {
      options.onClose(code, reason.toString())
    } else {
      reject(new Error(`uRun Live closed before the session started (${code} ${reason})`))
    }
  })
  return promise
}
