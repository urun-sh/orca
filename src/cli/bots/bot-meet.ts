// `orca bot meet-join` / `meet-leave`: this bot joins a Google Meet by voice, or hangs up.
import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { callBots } from './bot'

function callerSession(): string {
  const callerSessionId = readInjectedAgentSessionId()
  if (!callerSessionId) {
    throw new RuntimeClientError('invalid_argument', "Run this from a bot's chat.")
  }
  return callerSessionId
}

export const BOT_MEET_HANDLERS: Record<string, CommandHandler> = {
  'bot meet-join': async ({ flags, client, json }) => {
    const joining = await callBots<{ url: string; state: string }>(client, 'bots.meetJoin', {
      callerSessionId: callerSession(),
      url: getRequiredStringFlag(flags, 'url')
    })
    printResult(
      joining,
      json,
      (value) =>
        `Joining ${value.url}. Orca posts how it goes in this thread; someone in the meeting has to let you in.`
    )
  },
  'bot meet-leave': async ({ client, json }) => {
    const result = await callBots<{ left: boolean }>(client, 'bots.meetLeave', {
      callerSessionId: callerSession()
    })
    printResult(result, json, (value) =>
      value.left ? 'Left the meeting.' : 'You are not in a meeting.'
    )
  }
}
