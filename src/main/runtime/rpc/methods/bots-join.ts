// `orca bot join <url>` / `leave`: the bot joins a meeting by voice through its urun-live, or hangs up.
import { BotJoin, BotLeave } from '../../../../shared/rpc-contract/bots-join-params'
import { dialIntoMeeting } from '../../../voice/voice-host'
import { JoinCalls, meetingLink } from '../../../voice/voice-join-call'
import { defineMethod, InvalidArgumentError } from '../core'
import { callingBot, threadTranscript } from './bots-voice-link'

const meetings = new JoinCalls()

export const BOT_JOIN_METHOD = defineMethod({
  name: 'bots.join',
  permission: 'workspace',
  params: BotJoin,
  handler: async ({ callerSessionId, url }, context): Promise<{ url: string; state: string }> => {
    const bot = callingBot(context, callerSessionId)
    const link = meetingLink(url)
    if (!link) {
      throw new InvalidArgumentError('That is not a meeting link (https://…, one word).')
    }
    try {
      const call = meetings.join({
        bot,
        meeting: { url: link, name: bot.name },
        // The call runs in the chat that asked, so it has the thread's context and can hang up.
        dial: (meeting, dialer) => dialIntoMeeting(bot, meeting, dialer, callerSessionId),
        thread: threadTranscript(context.runtime, bot.id, callerSessionId)
      })
      return { url: link, state: call.state }
    } catch (error) {
      throw new InvalidArgumentError(error instanceof Error ? error.message : String(error))
    }
  }
})

export const BOT_LEAVE_METHOD = defineMethod({
  name: 'bots.leave',
  permission: 'workspace',
  params: BotLeave,
  handler: async ({ callerSessionId }, context): Promise<{ left: boolean }> => {
    const bot = callingBot(context, callerSessionId)
    const call = meetings.leave(bot.id)
    if (call) {
      await call.ended
    }
    return { left: call !== null }
  }
})
