import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { requiredString } from './rpc-param-primitives'

export const BotVoiceLink = lazyZodSchema(() =>
  z.object({
    callerSessionId: requiredString("Run this from a bot's chat."),
    // Who the link is for, as given (an email, else a Slack name or id); the panel caps it at 200.
    user: requiredString('Missing required --user').pipe(z.string().max(200))
  })
)
