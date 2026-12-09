// `orca bot voice-link`: a call link where someone talks to this bot by voice, its call already dialing.
import { randomUUID } from 'node:crypto'
import { BotVoiceLink } from '../../../../shared/rpc-contract/bots-voice-link-params'
import { cloudConversation } from '../../../../shared/connectors/connector-cloud-contract'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { postConnectorAction } from '../../../connector-cloud/connector-actions'
import { slackActionArgs } from '../../../connector-cloud/connector-slack-text'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import type { VoiceTranscriptPost } from '../../../voice/voice-call-transcript'
import { voiceCallLink } from '../../../voice/voice-host'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { defineMethod, InvalidArgumentError, type RpcContext } from '../core'

const TRANSCRIPT_POST_TIMEOUT_MS = 30_000

/** Posts as the bot into the Slack thread the chat answers now, the one the link was asked from. */
function threadTranscript(
  runtime: RpcContext['runtime'],
  botId: string,
  sessionId: string
): VoiceTranscriptPost | undefined {
  const target = runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(sessionId))
  const conversation = target?.key.source === 'slack' ? cloudConversation(target.key) : null
  if (!conversation) {
    return undefined
  }
  return async (text) => {
    const cloud = runtime.getConnectorCloud()
    if (!cloud) {
      throw new Error('this Orca is not connected to Orca Cloud')
    }
    // A reply goes to the conversation it names; the cloud refuses a post without a place.
    const answer = await postConnectorAction(
      cloud,
      {
        botId,
        verb: 'reply',
        args: slackActionArgs({ text, postId: randomUUID() }),
        conversation
      },
      AbortSignal.timeout(TRANSCRIPT_POST_TIMEOUT_MS)
    )
    if (!answer.ok || !answer.value.ok) {
      throw new Error(
        answer.ok ? answer.value.message : (answer.error ?? `HTTP ${answer.status ?? 'none'}`)
      )
    }
    const { url } = answer.value.result
    console.warn(
      `[voice] posted a call transcript to its thread: ${typeof url === 'string' ? url : '(no link)'}`
    )
  }
}

export const BOT_VOICE_LINK_METHOD = defineMethod({
  name: 'bots.voiceLink',
  permission: 'workspace',
  params: BotVoiceLink,
  handler: async (
    { callerSessionId, user },
    context
  ): Promise<{ url: string; expiresAt: string }> => {
    const { runtime, pairedDeviceId } = context
    runtime.bots.assertEnabled()
    const verified = sessionCallerOf(context.orchestrationCaller)?.sessionId
    // A session id names a chat only on its own host, and only that chat asks for its own link.
    const bot =
      pairedDeviceId === undefined && (!verified || verified === callerSessionId)
        ? botOfSession(runtime.bots, callerSessionId)
        : null
    if (!bot) {
      throw new InvalidArgumentError("Run this from a bot's chat.")
    }
    return voiceCallLink(bot, user, threadTranscript(runtime, bot.id, callerSessionId))
  }
})
