// `orca bot voice-link`: a call link where someone talks to this bot by voice, its call already dialing.
import { BotVoiceLink } from '../../../../shared/rpc-contract/bots-voice-link-params'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { voiceCallLink } from '../../../voice/voice-host'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { defineMethod, InvalidArgumentError } from '../core'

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
    return voiceCallLink(bot, user)
  }
})
