// `orca bot voice-link`: a call link where someone talks to this bot by voice, its call already dialing.
import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { getOptionalStringFlag, getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { callBots } from './bot'

export const BOT_VOICE_LINK_HANDLERS: Record<string, CommandHandler> = {
  'bot voice-link': async ({ flags, client, json }) => {
    const callerSessionId = readInjectedAgentSessionId()
    if (!callerSessionId) {
      throw new RuntimeClientError('invalid_argument', "Run this from a bot's chat.")
    }
    const user = getRequiredStringFlag(flags, 'user')
    const link = await callBots<{ url: string; expiresAt: string }>(client, 'bots.voiceLink', {
      callerSessionId,
      user,
      open: getOptionalStringFlag(flags, 'open')
    })
    printResult(
      link,
      json,
      (value) => `${value.url}\nPost it in the thread. It works once, until ${value.expiresAt}.`
    )
  }
}
