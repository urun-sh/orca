// `orca bot voice-link`: a single-use page where the person this turn answers talks to the bot.
import { BotVoiceLink } from '../../../../shared/rpc-contract/bots-voice-link-params'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { mintVoiceLink, voiceConversationGrant } from '../../../voice/voice-host'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { defineMethod, InvalidArgumentError } from '../core'
import { readBotTurn } from './orchestration/messaging/bot-recipient'

export const BOT_VOICE_LINK_METHOD = defineMethod({
  name: 'bots.voiceLink',
  permission: 'workspace',
  params: BotVoiceLink,
  handler: async ({ callerSessionId }, context): Promise<{ url: string; expiresAt: number }> => {
    const { runtime, pairedDeviceId } = context
    runtime.bots.assertEnabled()
    const verified = sessionCallerOf(context.orchestrationCaller)?.sessionId
    // A session id names a chat only on its own host, and only that chat mints for its turn.
    const bot =
      pairedDeviceId === undefined && (!verified || verified === callerSessionId)
        ? botOfSession(runtime.bots, callerSessionId)
        : null
    if (!bot) {
      throw new InvalidArgumentError("Run this from a bot's chat.")
    }
    const { turn, conversation } = await readBotTurn(
      runtime,
      runtime.getOrchestrationDb(),
      callerSessionId
    )
    const grant = voiceConversationGrant(bot.name, callerSessionId, conversation, turn.askedBy)
    if (typeof grant === 'string') {
      throw new InvalidArgumentError(grant)
    }
    return mintVoiceLink(grant)
  }
})
