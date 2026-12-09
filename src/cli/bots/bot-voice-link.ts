// `orca bot voice-link`: the admin.urun.sh Talk page where someone talks to this bot by voice.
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
    const link = await callBots<{ url: string }>(client, 'bots.voiceLink', { callerSessionId })
    printResult(link, json, (value) => `${value.url}\nPost it in the thread.`)
  }
}
