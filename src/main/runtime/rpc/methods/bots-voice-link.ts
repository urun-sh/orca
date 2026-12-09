// `orca bot voice-link`: the admin.urun.sh Talk page where someone talks to this bot by voice.
import { BotVoiceLink } from '../../../../shared/rpc-contract/bots-voice-link-params'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { voiceTalkUrl } from '../../../voice/voice-host'
import { sessionCallerOf } from '../../orchestration/addressing/orchestration-caller-identity'
import { defineMethod, InvalidArgumentError } from '../core'

export const BOT_VOICE_LINK_METHOD = defineMethod({
  name: 'bots.voiceLink',
  permission: 'workspace',
  params: BotVoiceLink,
  handler: ({ callerSessionId }, context): { url: string } => {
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
    return { url: voiceTalkUrl(bot.id) }
  }
})
