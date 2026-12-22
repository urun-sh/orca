import * as z from 'zod'
import { lazyZodSchema } from '../schema/lazy-zod-schema'
import { requiredString } from './rpc-param-primitives'

// Zulip's own upload limit is 25 MiB a file; a reply takes the same count as Slack's.
export const ZULIP_MAX_FILE_BYTES = 25 * 1024 * 1024
const ZULIP_MAX_FILES = 10

const ZulipFileParam = z.object({
  name: z.string().trim().min(1).max(200),
  // Where `agentSessionAttachment.uploadCommit` put the bytes: one RPC message is too small for them.
  path: z.string().min(1).max(4096)
})

const words = z.string().max(20_000).optional()
const files = z.array(ZulipFileParam).max(ZULIP_MAX_FILES).optional()

/** `orca zulip post`: a channel's topic, as the calling bot. */
export const ZulipPost = lazyZodSchema(() =>
  z
    .object({
      callerSessionId: requiredString("Run this from a bot's chat."),
      channel: requiredString('Missing required --channel').pipe(z.string().max(200)),
      topic: requiredString('Missing required --topic').pipe(z.string().max(200)),
      text: words,
      files
    })
    .refine((params) => params.text || params.files?.length, 'Give --text or --file.')
)

/** `orca bot reply --file` in a Zulip conversation: the words and the files as one message. */
export const ZulipReply = lazyZodSchema(() =>
  z.object({
    sessionId: requiredString("Run this from a bot's chat."),
    text: words,
    files: z.array(ZulipFileParam).min(1).max(ZULIP_MAX_FILES)
  })
)
