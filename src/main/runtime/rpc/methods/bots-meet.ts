// `orca bot meet-join <url>` / `meet-leave`: the bot joins a Google Meet by voice, or hangs up.
import { BotMeetJoin, BotMeetLeave } from '../../../../shared/rpc-contract/bots-meet-params'
import { googleMeetUrl } from '../../../meet/google-meet-url'
import { MEET_BY, MeetCalls } from '../../../meet/meet-call'
import { dialIntoCall } from '../../../voice/voice-host'
import { defineMethod, InvalidArgumentError } from '../core'
import { callingBot, threadTranscript } from './bots-voice-link'

const meetings = new MeetCalls()

export const BOT_MEET_JOIN_METHOD = defineMethod({
  name: 'bots.meetJoin',
  permission: 'workspace',
  params: BotMeetJoin,
  handler: async ({ callerSessionId, url }, context): Promise<{ url: string; state: string }> => {
    const bot = callingBot(context, callerSessionId)
    const meeting = googleMeetUrl(url)
    if (!meeting) {
      throw new InvalidArgumentError(
        'That is not a Google Meet link (https://meet.google.com/abc-defg-hij).'
      )
    }
    try {
      const call = meetings.join({
        bot,
        url: meeting,
        // The call runs in the chat that asked, so it has the thread's context and can hang up.
        dial: (dialer) => dialIntoCall(bot, MEET_BY, dialer, callerSessionId),
        thread: threadTranscript(context.runtime, bot.id, callerSessionId)
      })
      return { url: meeting, state: call.state }
    } catch (error) {
      throw new InvalidArgumentError(error instanceof Error ? error.message : String(error))
    }
  }
})

export const BOT_MEET_LEAVE_METHOD = defineMethod({
  name: 'bots.meetLeave',
  permission: 'workspace',
  params: BotMeetLeave,
  handler: async ({ callerSessionId }, context): Promise<{ left: boolean }> => {
    const bot = callingBot(context, callerSessionId)
    const call = meetings.leave(bot.id)
    if (call) {
      await call.ended
    }
    return { left: call !== null }
  }
})
