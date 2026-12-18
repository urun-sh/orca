// `orca bot voice-link`: a call link where someone talks to this bot by voice, its call already dialing.
import { randomUUID } from 'node:crypto'
import { BotVoiceLink } from '../../../../shared/rpc-contract/bots-voice-link-params'
import { slackThreadOfRef } from '../../../external-conversations/external-conversation-leave-eligibility'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { postConnectorAction } from '../../../connector-cloud/connector-actions'
import type { ConnectorActionArgs } from '../../../../shared/connector-action-contract'
import { slackActionArgs } from '../../../connector-cloud/connector-slack-text'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import type { VoiceTranscriptThread } from '../../../voice/voice-call-transcript'
import { voiceCallLink } from '../../../voice/voice-host'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { zulipTranscript } from '../../../zulip/zulip-bot-act'
import { defineMethod, InvalidArgumentError, type RpcContext } from '../core'

const TRANSCRIPT_POST_TIMEOUT_MS = 30_000

/** Posts as the bot into the Slack thread or Zulip conversation the chat answers now, the one the call was asked from. */
export function threadTranscript(
  runtime: RpcContext['runtime'],
  botId: string,
  sessionId: string
): VoiceTranscriptThread | undefined {
  const target = runtime.getExternalConversationSeam()?.replyTarget(chatPaneKey(sessionId))
  if (target?.key.source === 'zulip') {
    return zulipTranscript(target.key.externalId)
  }
  // A Slack conversation's id is `T:C:thread:UBOT`; its thread's ref is `slack:T:C:thread`.
  const thread =
    target?.key.source === 'slack' ? `slack:${target.key.externalId.split(':', 3).join(':')}` : null
  if (!thread || !slackThreadOfRef(thread)) {
    return undefined
  }
  // Names the thread, outside its conversation: the cloud sends a post or attach in the
  // conversation back to `orca bot reply`, whose turn has ended by now.
  const act = async (
    verb: 'post' | 'attach',
    ref: string,
    args: ConnectorActionArgs
  ): Promise<Record<string, unknown>> => {
    const cloud = runtime.getConnectorCloud()
    if (!cloud) {
      throw new Error('this Orca is not connected to Orca Cloud')
    }
    const answer = await postConnectorAction(
      cloud,
      { botId, verb, ref, args: slackActionArgs(args) },
      AbortSignal.timeout(TRANSCRIPT_POST_TIMEOUT_MS)
    )
    if (!answer.ok || !answer.value.ok) {
      throw new Error(
        answer.ok ? answer.value.message : (answer.error ?? `HTTP ${answer.status ?? 'none'}`)
      )
    }
    return answer.value.result
  }
  const linkOf = ({ url, target: posted }: Record<string, unknown>): string =>
    typeof url === 'string' ? url : JSON.stringify(posted ?? null)
  return {
    post: async (text) => {
      const posted = await act('post', thread, { text, postId: randomUUID() })
      console.warn(`[voice] posted a call transcript to its thread: ${linkOf(posted)}`)
    },
    // As `orca slack attach`: a slot cut for the file, its bytes to the slot, then the post.
    attach: async ({ name, text, comment }) => {
      const bytes = Buffer.from(text, 'utf8')
      const stageId = randomUUID()
      const staged = await act('attach', thread, {
        upload: { name, size: bytes.length },
        stage: true,
        postId: stageId
      })
      const upload = staged.upload as { url?: unknown } | undefined
      if (typeof upload?.url !== 'string') {
        throw new Error("Orca Cloud didn't say where to send the file")
      }
      const sent = await fetch(upload.url, {
        method: 'POST',
        body: bytes,
        signal: AbortSignal.timeout(TRANSCRIPT_POST_TIMEOUT_MS)
      })
      await sent.body?.cancel().catch(() => {})
      if (!sent.ok) {
        throw new Error(`Slack didn't take ${name} (HTTP ${sent.status})`)
      }
      const place = (staged.target as { ref?: unknown } | undefined)?.ref
      const posted = await act('attach', typeof place === 'string' ? place : thread, {
        files: [stageId],
        text: comment,
        postId: randomUUID()
      })
      console.warn(`[voice] attached a call's transcript to its thread: ${linkOf(posted)}`)
    }
  }
}

/** The bot whose chat `callerSessionId` is, on this host. A session id names a chat only on its
 *  own host, and only that chat asks for itself. */
export function callingBot(
  context: RpcContext,
  callerSessionId: string
): { id: string; name: string } {
  const { runtime, pairedDeviceId } = context
  runtime.bots.assertEnabled()
  const verified = sessionCallerOf(context.orchestrationCaller)?.sessionId
  const bot =
    pairedDeviceId === undefined && (!verified || verified === callerSessionId)
      ? botOfSession(runtime.bots, callerSessionId)
      : null
  if (!bot) {
    throw new InvalidArgumentError("Run this from a bot's chat.")
  }
  return bot
}

export const BOT_VOICE_LINK_METHOD = defineMethod({
  name: 'bots.voiceLink',
  permission: 'workspace',
  params: BotVoiceLink,
  handler: async (
    { callerSessionId, user },
    context
  ): Promise<{ url: string; expiresAt: string }> => {
    const bot = callingBot(context, callerSessionId)
    return voiceCallLink(
      bot,
      user,
      callerSessionId,
      threadTranscript(context.runtime, bot.id, callerSessionId)
    )
  }
})
