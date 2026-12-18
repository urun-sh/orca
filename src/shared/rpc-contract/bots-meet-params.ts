import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { requiredString } from './rpc-param-primitives'

export const BotMeetJoin = lazyZodSchema(() =>
  z.object({
    callerSessionId: requiredString("Run this from a bot's chat."),
    url: requiredString('Missing the meeting link').pipe(z.string().max(2000))
  })
)

export const BotMeetLeave = lazyZodSchema(() =>
  z.object({
    callerSessionId: requiredString("Run this from a bot's chat.")
  })
)
