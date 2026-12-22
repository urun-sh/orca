// One Socket Mode connection per Slack app: Slack pushes the app's events over it, so the drop-in
// needs no public URL. Each envelope is acknowledged before it is handled; Slack retries the
// unacknowledged ones, which the intake dedupes by event id.
import type { SlackAppConfig } from './dropin-config.js'
import type { SlackCall } from './slack-web-api.js'

const MAX_RECONNECT_MS = 30_000

export type SlackEventsPayload = {
  team_id?: string
  api_app_id?: string
  event_id?: string
  event?: Record<string, unknown>
}

export class SlackSocketConnection {
  connected = false
  // When it last went down (or first started); null while up.
  downSince: number | null
  lastEventAt: number | null = null
  private socket: WebSocket | null = null
  private stopped = false
  private failures = 0
  private retryTimer: NodeJS.Timeout | undefined

  constructor(
    readonly app: SlackAppConfig,
    private readonly call: SlackCall,
    private readonly onEvents: (app: SlackAppConfig, payload: SlackEventsPayload) => Promise<void>,
    private readonly now: () => number = Date.now
  ) {
    this.downSince = now()
  }

  start(): void {
    this.stopped = false
    void this.connect()
  }

  stop(): void {
    this.stopped = true
    clearTimeout(this.retryTimer)
    this.socket?.close()
  }

  private async connect(): Promise<void> {
    if (this.stopped) return
    const opened = await this.call('apps.connections.open', this.app.appToken, {})
    if (!opened.ok || typeof opened.data.url !== 'string') {
      const error = opened.ok ? 'no_url' : opened.error
      console.warn(JSON.stringify({ event: 'slack_socket_open_failed', app: this.app.appId, error }))
      this.retry(opened.ok ? null : opened.retryAfterMs)
      return
    }
    const socket = new WebSocket(opened.data.url)
    this.socket = socket
    socket.addEventListener('message', (message) => {
      void this.receive(socket, String(message.data))
    })
    socket.addEventListener('close', () => {
      if (this.socket !== socket) return
      this.socket = null
      this.wentDown()
      this.retry(null)
    })
    socket.addEventListener('error', () => {
      socket.close()
    })
  }

  private async receive(socket: WebSocket, raw: string): Promise<void> {
    let envelope: { envelope_id?: string; type?: string; payload?: SlackEventsPayload; reason?: string }
    try {
      envelope = JSON.parse(raw) as typeof envelope
    } catch {
      return
    }
    if (envelope.envelope_id) {
      socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }))
    }
    if (envelope.type === 'hello') {
      this.connected = true
      this.downSince = null
      this.failures = 0
      console.log(JSON.stringify({ event: 'slack_socket_connected', app: this.app.appId }))
      return
    }
    if (envelope.type === 'disconnect') {
      // Slack asks for a fresh connection (refresh or rollout); the close handler reconnects.
      console.log(JSON.stringify({ event: 'slack_socket_disconnect', app: this.app.appId, reason: envelope.reason }))
      socket.close()
      return
    }
    if (envelope.type === 'events_api' && envelope.payload) {
      this.lastEventAt = this.now()
      try {
        await this.onEvents(this.app, envelope.payload)
      } catch (error) {
        console.error(JSON.stringify({ event: 'slack_event_failed', app: this.app.appId, error: String(error) }))
      }
    }
  }

  private wentDown(): void {
    if (this.connected) {
      console.warn(JSON.stringify({ event: 'slack_socket_closed', app: this.app.appId }))
    }
    this.connected = false
    this.downSince ??= this.now()
  }

  private retry(retryAfterMs: number | null): void {
    if (this.stopped) return
    this.failures += 1
    const delay = Math.max(retryAfterMs ?? 0, Math.min(MAX_RECONNECT_MS, 500 * 2 ** Math.min(this.failures, 6)))
    this.retryTimer = setTimeout(() => void this.connect(), delay)
    this.retryTimer.unref()
  }
}
