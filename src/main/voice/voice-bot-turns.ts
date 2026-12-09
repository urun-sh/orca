// A spoken request as a turn in the bot's chat, and the words that turn ended with.
import { randomUUID } from 'node:crypto'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import {
  runtimeChatHost,
  watchChatNews
} from '../external-conversations/external-conversation-chat'
import { runtimeBotChats } from '../bots/bot-chat-session'
import { chatThatTookIt } from '../bots/bot-automation-sessions'
import type { VoiceGrant } from './voice-links'
import { voiceRequestText } from './voice-call'

// A bot's turn can run long; the call keeps talking meanwhile, and the answer still lands in Slack.
const VOICE_TURN_TIMEOUT_MS = 15 * 60_000

/** Sends the request into the grant's chat and resolves with the first turn end there after it. */
export async function runVoiceTurn(
  runtime: OrcaRuntimeService,
  grant: VoiceGrant,
  request: string,
  timeoutMs = VOICE_TURN_TIMEOUT_MS
): Promise<string> {
  const text = voiceRequestText(request)
  const chats = runtimeChatHost(runtime)
  await chats.ensure()
  const sentAt = Date.now()
  let sessionId: string | null =
    grant.target.kind === 'conversation' ? grant.target.sessionId : null
  const { promise, resolve, reject } = Promise.withResolvers<string>()
  // Watching before the send, so a turn that ends at once is not missed.
  const stop = watchChatNews(
    chats,
    (news) => {
      if (news.kind === 'closed' && news.sessionId === sessionId) {
        reject(new Error('the chat closed'))
      }
      if (news.kind !== 'turn-ended' || news.sessionId !== sessionId || news.at < sentAt) {
        return
      }
      void news
        .readTurn()
        .then((turn) => resolve(turn.turnBotProse ?? turn.lastAssistantMessage ?? ''), reject)
    },
    'voice-calls'
  )
  const timer = setTimeout(() => reject(new Error('the bot is still working')), timeoutMs)
  try {
    if (grant.target.kind === 'conversation') {
      const seam = runtime.getExternalConversationSeam()
      if (!seam) {
        throw new Error('conversations are not running')
      }
      const delivery = await seam.send(
        runtimeConversationHost(runtime),
        grant.target.conversation,
        `voice:${randomUUID()}`,
        { text, asker: { ...grant.target.asker, text: request } }
      )
      if (delivery.outcome === 'refused') {
        throw new Error(delivery.reason)
      }
    } else {
      const sent = await runtimeBotChats(runtime).sendToChat(
        grant.target.botId,
        `${grant.target.by} on a voice call from the uRun admin panel:\n\n${text}`
      )
      sessionId = chatThatTookIt(sent).sessionId
    }
    return await promise
  } finally {
    clearTimeout(timer)
    stop()
  }
}
