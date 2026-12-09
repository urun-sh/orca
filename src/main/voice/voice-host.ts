// This host's voice call bridge and the admin panel it answers to; the routes and the voice link share them.
import { readFileSync } from 'node:fs'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { verifyVoiceAdminGrant } from './voice-admin-grant'
import { VoiceBridges } from './voice-bridge'
import { createVoiceRoutes } from './voice-routes'

let listenerPort: number | null = null
// Mounted on the surface pod, so admin works there without setting the env.
const ADMIN_TOKEN_DEFAULT_FILE = '/etc/orca/agent-credentials/admin-bot-token'

/** A secret file named by env (else `fallback`), read per call so a rotated file needs no restart;
 *  '' when unreadable. */
function secretFile(env: string, fallback: string): string {
  const path = process.env[env] || fallback
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

function adminOrigin(): string {
  return process.env.ORCA_VOICE_ADMIN_ORIGIN || 'https://admin.urun.sh'
}

function adminBotToken(): string {
  return secretFile('ORCA_VOICE_ADMIN_TOKEN_FILE', ADMIN_TOKEN_DEFAULT_FILE)
}

export function runtimeVoiceRoutes(runtime: OrcaRuntimeService): WebSocketTransportRoutes {
  return createVoiceRoutes({
    bridges: new VoiceBridges(),
    listenerPort: () => listenerPort,
    startBridge: async (botId, url, by) => {
      // Loaded on the first call: the runtime listener starts without the chat machinery.
      const [{ runtimeBotChats }, { chatThatTookIt }] = await Promise.all([
        import('../bots/bot-chat-session'),
        import('../bots/bot-automation-sessions')
      ])
      const text = `/urun-live bridge ${url} ${by}`
      // 'now': a busy bot still takes the call at once instead of after its running turn.
      const chats = runtimeBotChats(runtime)
      chatThatTookIt(await chats.sendToChat(botId, text, undefined, undefined, 'now'))
    },
    restartAgent: async (botId) => {
      // Lazy for the same reason as startBridge's.
      const { runtimeBotChats, requireStructuredHost } = await import('../bots/bot-chat-session')
      const host = await requireStructuredHost(runtime)
      let stopped = false
      // A refused close throws; a busy chat refuses, so its running turn is never cut.
      await runtimeBotChats(runtime)
        .withChat(botId, (sessionId) =>
          host.close(sessionId, 'evict', (work) => (stopped = work.state !== 'busy'))
        )
        .catch(() => {})
      return stopped
    },
    admin: {
      enabled: () => Boolean(adminBotToken()),
      verify: (grant) =>
        verifyVoiceAdminGrant({ origin: adminOrigin(), botToken: adminBotToken() }, grant),
      origin: adminOrigin,
      bots: () => runtime.bots.list().map((bot) => ({ id: bot.id, name: bot.name }))
    }
  })
}

/** The runtime listener's port, which the bot's urun-live extension dials on loopback. */
export function setVoiceListener(wsEndpoint: string | null): void {
  listenerPort = wsEndpoint ? Number(new URL(wsEndpoint).port) || null : null
}

/** The admin.urun.sh Talk page for a bot; the call there runs in the bot's own chat. */
export function voiceTalkUrl(botId: string): string {
  const url = new URL('/talk', adminOrigin())
  url.searchParams.set('bot', botId)
  return url.toString()
}
