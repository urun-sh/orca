// This host's voice call bridge and the admin panel it answers to; the routes and the voice link share them.
import { readFileSync } from 'node:fs'
import { OWNER_ACTS_FOR } from '../../shared/bots/bot-acts-for'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { mintVoiceCallLink, verifyVoiceAdminGrant } from './voice-admin-grant'
import { VoiceBridges } from './voice-bridge'
import { releaseMailWhenCallsEnd } from './voice-call-mail-hold'
import type { VoiceTranscriptThread } from './voice-call-transcript'
import { handToExtension } from './voice-control-door'
import {
  dialBot,
  type MeetingJoin,
  startBridgeCommand,
  type VoiceDialDeps,
  type VoiceDialer,
  type VoiceDialResult,
  VOICE_TAKE_CALL_MS
} from './voice-dial'
import { createVoiceRoutes, type VoiceRoutes, type VoiceRoutesDeps } from './voice-routes'

let listenerPort: number | null = null
let routes: VoiceRoutes | null = null
let dialDeps: VoiceDialDeps | null = null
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
  const deps: VoiceRoutesDeps = {
    bridges: new VoiceBridges(),
    listenerPort: () => listenerPort,
    startBridge: (botId, url, by, signal, chat, meeting) =>
      startBridgeInChat(
        runtime,
        botId,
        meeting
          ? `/urun-live join ${meeting.url} --relay ${url} --name ${meeting.name}`
          : `/urun-live bridge ${url} ${by}`,
        signal,
        chat
      ),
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
  }
  dialDeps = deps
  routes = createVoiceRoutes(deps)
  return routes
}

/** `startBridgeCommand` on the bot's real chats: `chat` when the call was asked for from one. */
async function startBridgeInChat(
  runtime: OrcaRuntimeService,
  botId: string,
  command: string,
  signal: AbortSignal,
  chat?: string
): Promise<string> {
  // Loaded on the first call: the runtime listener starts without the chat machinery.
  const [
    chatSession,
    { botTurns, chatThatTookIt },
    { mintAgentSessionOperationId },
    { structuredAgentSessionPayloadFingerprint }
  ] = await Promise.all([
    import('../bots/bot-chat-session'),
    import('../bots/bot-automation-sessions'),
    import('../runtime/orchestration/mailbox/structured-pointer/structured-pointer-operation-id'),
    import('../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation')
  ])
  const bot = runtime.bots.list().find((entry) => entry.id === botId)
  if (!bot) {
    throw new Error('bot_not_found')
  }
  return startBridgeCommand(
    {
      busy: () => Boolean(bot.chatSessionId && botTurns.running(bot.chatSessionId)),
      homeChat: () => bot.chatSessionId || undefined,
      handDirect: handToExtension,
      startOwnChat: async (text) => {
        const clientMessageId = mintAgentSessionOperationId(Date.now())
        const sessionId = await chatSession.startBotSession(runtime, bot, {
          message: { text, clientMessageId },
          background: true,
          // A caller is waiting: the call never queues behind the host's other new chats.
          newChatAdmissionExempt: true,
          actsFor: { actsFor: [...OWNER_ACTS_FOR] }
        })
        return { sessionId, clientMessageId }
      },
      send: async (text, delivery) =>
        chatThatTookIt(
          await chatSession
            .runtimeBotChats(runtime)
            .sendToChat(botId, text, undefined, undefined, delivery)
        ),
      sendToSession: async (sessionId, text, delivery) =>
        chatThatTookIt(
          await chatSession
            .runtimeBotChats(runtime)
            .sendToSession(botId, sessionId, text, undefined, undefined, delivery)
        ),
      agentHasIt: async (sessionId, clientMessageId, gaveUp) => {
        const host = await chatSession.requireStructuredHost(runtime)
        // The dial gives up at its 90 s through `gaveUp`; the budget only bounds the waiter.
        const settled = await host.waitForSendSettlement(sessionId, clientMessageId, {
          until: 'agent-has-it',
          budgetMs: VOICE_TAKE_CALL_MS,
          signal: gaveUp
        })
        // A card someone else withdrew or returned, or a refused send, never reaches the agent.
        if (
          !settled ||
          'queued' in settled.value ||
          settled.value.submission.dispatchState === 'rejected'
        ) {
          throw new Error(`${bot.name}'s chat did not hand the call to its agent`)
        }
      },
      withdraw: async (sessionId, clientMessageId) => {
        const host = await chatSession.requireStructuredHost(runtime)
        const fence = host.deps.store.getConversation(sessionId)?.currentFence
        const fields = { messageId: clientMessageId }
        const result =
          fence === undefined
            ? null
            : await host
                .queuedMessageDelete(
                  { callerKey: `bot-chat:${botId}` },
                  {
                    envelope: {
                      sessionId,
                      clientOperationId: mintAgentSessionOperationId(Date.now()),
                      expectedRuntimeFence: fence,
                      payloadFingerprint: structuredAgentSessionPayloadFingerprint({
                        method: 'agentSession.queuedMessageDelete',
                        sessionId,
                        fields
                      })
                    },
                    ...fields
                  }
                )
                .catch(() => null)
        // Handed over in the meantime, it runs and fails fast on its spent token.
        if (!result?.ok || !result.value.deleted) {
          console.warn(`[voice] could not take back ${bot.name}'s bridge command from ${sessionId}`)
        }
      }
    },
    command,
    signal,
    chat
  )
}

/** The runtime listener's port, which the bot's urun-live extension dials on loopback. */
export function setVoiceListener(wsEndpoint: string | null): void {
  listenerPort = wsEndpoint ? Number(new URL(wsEndpoint).port) || null : null
}

/** A call link for one bot, its call already dialing: the panel's page URL with the warm call's id.
 *  The call runs in `chat`, the chat that asked for the link; `transcriptTo` gets the call's words
 *  once the link's call starts. */
export async function voiceCallLink(
  bot: { id: string; name: string },
  user: string,
  chat: string,
  transcriptTo?: VoiceTranscriptThread
): Promise<{ url: string; expiresAt: string }> {
  if (!routes) {
    throw new Error('voice calls are not served on this Orca yet')
  }
  const panel = { origin: adminOrigin(), botToken: adminBotToken() }
  const link = await mintVoiceCallLink(panel, { botId: bot.id, botName: bot.name, user })
  const warm = await routes.prewarm(link.grant, bot.id, chat)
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

/** Dials `bot` into `meeting`, in `chat`: its urun-live joins the meeting and relays the call's text
 *  frames back to `dialer`. */
export async function dialIntoMeeting(
  bot: { id: string; name: string },
  meeting: MeetingJoin,
  dialer: VoiceDialer,
  chat: string
): Promise<VoiceDialResult> {
  if (!dialDeps || listenerPort === null) {
    return { failed: 'voice calls are not served on this Orca yet' }
  }
  const label = `${bot.name} in ${meeting.url}`
  return dialBot(
    dialDeps,
    { bot, by: meeting.url, port: listenerPort, label, chat, meeting },
    dialer
  )
}
