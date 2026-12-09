import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { requiredString } from './rpc-param-primitives'

export const BotVoiceLink = lazyZodSchema(() =>
  z.object({
    callerSessionId: requiredString("Run this from a bot's chat.")
  })
)
