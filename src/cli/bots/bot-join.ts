// `orca bot join` / `leave`: this bot joins a meeting by voice, or hangs up.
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

export const BOT_JOIN_HANDLERS: Record<string, CommandHandler> = {
  'bot join': async ({ flags, client, json }) => {
    const joining = await callBots<{ url: string; state: string }>(client, 'bots.join', {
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
  'bot leave': async ({ client, json }) => {
    const result = await callBots<{ left: boolean }>(client, 'bots.leave', {
      callerSessionId: callerSession()
    })
    printResult(result, json, (value) =>
      value.left ? 'Left the meeting.' : 'You are not in a meeting.'
    )
  }
}
