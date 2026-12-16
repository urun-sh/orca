// This host's voice call bridge and the admin panel it answers to; the routes and the voice link share them.
import { readFileSync } from 'node:fs'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { mintVoiceCallLink, verifyVoiceAdminGrant } from './voice-admin-grant'
import { VoiceBridges } from './voice-bridge'
import { releaseMailWhenCallsEnd } from './voice-call-mail-hold'
import type { VoiceTranscriptThread } from './voice-call-transcript'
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
  releaseMailWhenCallsEnd(runtime)
  routes = createVoiceRoutes({
    bridges: new VoiceBridges(),
    listenerPort: () => listenerPort,
    startBridge: (botId, url, by) => startBridgeInChat(runtime, botId, `/urun-live bridge ${url} ${by}`),
    setComputer: async (botId, sessionId, on) => {
      // Lazy for the same reason as startBridgeInChat's.
      const [{ runtimeBotChats }, { chatThatTookIt }] = await Promise.all([
        import('../bots/bot-chat-session'),
        import('../bots/bot-automation-sessions')
      ])
      const text = `/computer ${on ? 'on' : 'off'}`
      const chats = runtimeBotChats(runtime)
      chatThatTookIt(await chats.sendToSession(botId, sessionId, text, undefined, undefined, 'now'))
    },
    restartAgent: async (sessionId) => {
      // Lazy for the same reason as startBridgeInChat's.
      const { requireStructuredHost } = await import('../bots/bot-chat-session')
      const host = await requireStructuredHost(runtime)
      let stopped = false
      // A refused close throws; a busy chat refuses, so its running turn is never cut.
      await host
        .close(sessionId, 'evict', (work) => (stopped = work.state !== 'busy'))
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

/** Has one of the bot's chats run `command`, and resolves with that chat once its agent has it, so
 *  the bridge token's 30 s start then. The Home Chat takes it unless it is mid-turn: a busy chat
 *  hands the command over only after its turn ends, so the call starts a chat of its own. */
async function startBridgeInChat(
  runtime: OrcaRuntimeService,
  botId: string,
  command: string
): Promise<string> {
  // Loaded on the first call: the runtime listener starts without the chat machinery.
  const [chatSession, { botTurns, chatThatTookIt }, { mintAgentSessionOperationId }, settlement] =
    await Promise.all([
      import('../bots/bot-chat-session'),
      import('../bots/bot-automation-sessions'),
      import('../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'),
      import('../native-chat/agent-session-wire/delivery/structured-agent-session-send-settlement')
    ])
  const bot = runtime.bots.list().find((entry) => entry.id === botId)
  if (!bot) {
    throw new Error('bot_not_found')
  }
  let sent: { sessionId: string; clientMessageId: string }
  if (bot.chatSessionId && botTurns.running(bot.chatSessionId)) {
    const clientMessageId = mintAgentSessionOperationId(Date.now())
    const sessionId = await chatSession.startBotSession(runtime, bot, {
      message: { text: command, clientMessageId },
      background: true,
      // A caller is waiting: the call never queues behind the host's other new chats.
      newChatAdmissionExempt: true,
      actsFor: { actsFor: [...OWNER_ACTS_FOR] }
    })
    sent = { sessionId, clientMessageId }
  } else {
    const chats = chatSession.runtimeBotChats(runtime)
    sent = chatThatTookIt(await chats.sendToChat(botId, command, undefined, undefined, 'now'))
  }
  const host = await chatSession.requireStructuredHost(runtime)
  await host
    .waitForSendSettlement(sent.sessionId, sent.clientMessageId, {
      until: 'dispatched',
      budgetMs: settlement.STRUCTURED_AGENT_SESSION_START_WAIT_MS
    })
    .catch((error: unknown) => {
      // Unknown is not refused: the token's 30 s start now instead.
      console.warn(`[voice] could not wait for ${bot.name}'s chat to take the call: ${String(error)}`)
    })
  return sent.sessionId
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
  transcriptTo?: VoiceTranscriptThread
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
