import { setTimeout as sleep } from 'node:timers/promises'
import type { SlackAppConfig } from './dropin-config.js'
import type { DropinStore } from './dropin-store.js'
import { findBotHost } from './connector-machine-state.js'
import { SlackSocketConnection, type SlackEventsPayload } from './slack-socket-mode.js'
import type { SlackCall } from './slack-web-api.js'

// Who the app is in Slack, from auth.test: its bot user (to skip its own messages and strip its
// mention) and its workspace.
export type SlackAppIdentity = { botUserId: string; teamId: string; teamName: string }

const IDENTITY_RETRY_MS = 30_000

/** The configured Slack apps: each one's tokens, Slack identity and Socket Mode connection. */
export class SlackAppRegistry {
  private readonly identities = new Map<string, SlackAppIdentity>()
  private readonly sockets: SlackSocketConnection[] = []

  constructor(
    readonly apps: readonly SlackAppConfig[],
    private readonly call: SlackCall,
    private readonly now: () => number = Date.now
  ) {}

  start(onEvents: (app: SlackAppConfig, payload: SlackEventsPayload) => Promise<void>): void {
    for (const app of this.apps) {
      const socket = new SlackSocketConnection(app, this.call, onEvents, this.now)
      this.sockets.push(socket)
      void this.learnIdentity(app).then(() => socket.start())
    }
  }

  stop(): void {
    for (const socket of this.sockets) socket.stop()
  }

  app(appId: string): SlackAppConfig | null {
    return this.apps.find((app) => app.appId === appId) ?? null
  }

  identity(appId: string): SlackAppIdentity | null {
    return this.identities.get(appId) ?? null
  }

  /** The app whose `bot` names this Orca bot, as the machines' hellos list it. */
  appForBot(store: DropinStore, botId: string): SlackAppConfig | null {
    return this.apps.find((app) => findBotHost(store, app.bot)?.bot.id === botId) ?? null
  }

  socketStatus(): { appId: string; connected: boolean; downSince: number | null; lastEventAt: number | null }[] {
    return this.sockets.map((socket) => ({
      appId: socket.app.appId,
      connected: socket.connected,
      downSince: socket.downSince,
      lastEventAt: socket.lastEventAt
    }))
  }

  private async learnIdentity(app: SlackAppConfig): Promise<void> {
    for (;;) {
      const result = await this.call('auth.test', app.botToken, {})
      if (result.ok && typeof result.data.user_id === 'string' && typeof result.data.team_id === 'string') {
        this.identities.set(app.appId, {
          botUserId: result.data.user_id,
          teamId: result.data.team_id,
          teamName: String(result.data.team ?? result.data.team_id)
        })
        return
      }
      console.warn(JSON.stringify({ event: 'slack_auth_test_failed', app: app.appId, error: result.ok ? 'no_ids' : result.error }))
      await sleep(IDENTITY_RETRY_MS)
    }
  }
}
