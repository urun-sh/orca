import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { requiredString } from './rpc-param-primitives'

export const BotVoiceLink = lazyZodSchema(() =>
  z.object({
    callerSessionId: requiredString("Run this from a bot's chat."),
    // Who the link is for, as given (an email, else a Slack name or id); the panel caps it at 200.
    user: requiredString('Missing required --user').pipe(z.string().max(200)),
    // A page the bot's call browser shows when the caller joins.
    open: z
      .custom<string>((v) => typeof v === 'string' && isHttpUrl(v), {
        message: '--open must be an http or https URL, like https://example.com/page'
      })
      .optional()
  })
)

function isHttpUrl(value: string): boolean {
  try {
    const { protocol } = new URL(value)
    return protocol === 'http:' || protocol === 'https:'
  } catch {
    return false
  }
}
