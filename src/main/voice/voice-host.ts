// This host's voice call bridge and the admin panel it answers to; the routes and the voice link share them.
import { readFileSync } from 'node:fs'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { mintVoiceCallLink, verifyVoiceAdminGrant } from './voice-admin-grant'
import { VoiceBridges } from './voice-bridge'
import type { VoiceTranscriptPost } from './voice-call-transcript'
import { createVoiceRoutes, type VoiceRoutes } from './voice-routes'

let listenerPort: number | null = null
let routes: VoiceRoutes | null = null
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
  routes = createVoiceRoutes({
    bridges: new VoiceBridges(),
    listenerPort: () => listenerPort,
    startBridge: async (botId, url, by) => {
      // Loaded on the first call: the runtime listener starts without the chat machinery.
      const [{ runtimeBotChats }, { chatThatTookIt }] = await Promise.all([
        import('../bots/bot-chat-session'),
        import('../bots/bot-automation-sessions')
      ])
      // 'now': a busy bot still takes the call at once instead of after its running turn.
      const chats = runtimeBotChats(runtime)
      // omp's computer helpers drive the call's desktop (urun-live); endBridge turns them off.
      chatThatTookIt(await chats.sendToChat(botId, '/computer on', undefined, undefined, 'now'))
      chatThatTookIt(
        await chats.sendToChat(botId, `/urun-live bridge ${url} ${by}`, undefined, undefined, 'now')
      )
    },
    endBridge: async (botId) => {
      // Lazy for the same reason as startBridge's.
      const [{ runtimeBotChats }, { chatThatTookIt }] = await Promise.all([
        import('../bots/bot-chat-session'),
        import('../bots/bot-automation-sessions')
      ])
      const chats = runtimeBotChats(runtime)
      chatThatTookIt(await chats.sendToChat(botId, '/computer off', undefined, undefined, 'now'))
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
      verify: (grant, botId) =>
        verifyVoiceAdminGrant({ origin: adminOrigin(), botToken: adminBotToken() }, grant, botId),
      origin: adminOrigin,
      bots: () => runtime.bots.list().map((bot) => ({ id: bot.id, name: bot.name }))
    }
  })
  return routes
}

/** The runtime listener's port, which the bot's urun-live extension dials on loopback. */
export function setVoiceListener(wsEndpoint: string | null): void {
  listenerPort = wsEndpoint ? Number(new URL(wsEndpoint).port) || null : null
}

/** A call link for one bot, its call already dialing: the panel's page URL with the warm call's id.
 *  `transcriptTo` gets the call's words once the link's call starts. */
export async function voiceCallLink(
  bot: { id: string; name: string },
  user: string,
  transcriptTo?: VoiceTranscriptPost
): Promise<{ url: string; expiresAt: string }> {
  if (!routes) {
    throw new Error('voice calls are not served on this Orca yet')
  }
  const panel = { origin: adminOrigin(), botToken: adminBotToken() }
  const link = await mintVoiceCallLink(panel, { botId: bot.id, botName: bot.name, user })
  const warm = await routes.prewarm(link.grant, bot.id)
  if (warm.status !== 202) {
    throw new Error(`could not dial ${bot.name} ahead of the call: ${warm.body.error}`)
  }
  if (transcriptTo) {
    routes.transcriptTo(link.grant, transcriptTo)
  }
  const url = new URL(link.url)
  url.searchParams.set('w', warm.body.warmId)
  return { url: url.toString(), expiresAt: warm.body.expiresAt }
}
