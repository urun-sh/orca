// `orca zulip post|provision|call-link`: this host's Zulip connector, as the calling bot.
import { readFile } from 'node:fs/promises'
import { readInjectedAgentSessionId } from '../../shared/agent-session/lifecycle/launch/agent-session-caller-env'
import { getRepeatedStringFlag, getRequiredStringFlag } from '../arguments/flags'
import type { CommandHandler } from '../dispatch/dispatch'
import { printResult } from '../output/command-result-output'
import { RuntimeClientError } from '../runtime/connection/types'
import { localFile } from '../slack/slack-action-files'
import { readMessageText } from '../slack/slack-action-args'

type Provisioned = { name: string; email: string; created: boolean; error?: string }

export const ZULIP_HANDLERS: Record<string, CommandHandler> = {
  'zulip post': async ({ flags, client, json, cwd }) => {
    const callerSessionId = readInjectedAgentSessionId()
    if (!callerSessionId) {
      throw new RuntimeClientError('invalid_argument', "Run this from a bot's chat.")
    }
    const channel = getRequiredStringFlag(flags, 'channel')
    const topic = getRequiredStringFlag(flags, 'topic')
    const text = await readMessageText(flags, cwd, false)
    const found = await Promise.all(
      getRepeatedStringFlag(flags, 'file').map((path) => localFile(cwd, path))
    )
    const files = await Promise.all(
      found.map(async (file) => ({
        name: file.name,
        data: (await readFile(file.path)).toString('base64')
      }))
    )
    const posted = await client.call<{ place: string }>('zulip.post', {
      callerSessionId,
      channel,
      topic,
      ...(text ? { text } : {}),
      ...(files.length > 0 ? { files } : {})
    })
    printResult(posted, json, (value) => `Posted to ${value.place}.`)
  },
  'zulip provision': async ({ client, json }) => {
    const done = await client.call<{ bots: Provisioned[] }>('zulip.provision')
    printResult(done, json, (value) =>
      value.bots
        .map((bot) =>
          bot.error
            ? `${bot.name}: refused (${bot.error})`
            : `${bot.name}: ${bot.email}${bot.created ? ' (new)' : ''}`
        )
        .join('\n')
    )
  },
  'zulip call-link': async ({ client, json }) => {
    const room = await client.call<{ url: string }>('zulip.callLink')
    printResult(room, json, (value) => value.url)
  }
}
