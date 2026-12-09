// `orca bot voice-link`: a single-use voice page for the person this Slack turn answers.
import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { callBots } from './bot'

export const BOT_VOICE_LINK_HANDLERS: Record<string, CommandHandler> = {
  'bot voice-link': async ({ client, json }) => {
    const callerSessionId = readInjectedAgentSessionId()
    if (!callerSessionId) {
      throw new RuntimeClientError('invalid_argument', "Run this from a bot's chat.")
    }
    const link = await callBots<{ url: string; expiresAt: number }>(client, 'bots.voiceLink', {
      callerSessionId
    })
    printResult(
      link,
      json,
      (value) =>
        `${value.url}\nOpens once, until ${new Date(value.expiresAt).toISOString()}. Post it in the thread.`
    )
  }
}
