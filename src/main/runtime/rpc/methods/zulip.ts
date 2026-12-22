// `orca zulip post|provision|call-link` and `orca bot reply --file` in Zulip: this host's Zulip connector, as the calling bot.
import {
  ZULIP_MAX_FILE_BYTES,
  ZulipPost,
  ZulipReply
} from '../../../../shared/rpc-contract/zulip-params'
import { botOfSession } from '../../../bots/bot-session-tabs'
import { chatPaneKey } from '../../../external-conversations/external-conversation-chat'
import { getAgentSessionAttachmentStore } from '../../../native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { ZulipRefusal, type ZulipFile } from '../../../zulip/zulip-connector'
import { asZulip, connectedZulip, replyOnZulip } from '../../../zulip/zulip-bot-act'
import { callingBot } from './bots-voice-link'
import { defineMethod } from '../core'

/** The bytes the CLI uploaded to this host's chat attachment store. */
const filesOf = (files: { name: string; path: string }[] = []): Promise<ZulipFile[]> =>
  Promise.all(
    files.map(async ({ name, path }) => {
      const store = getAgentSessionAttachmentStore()
      if (!store) {
        throw new Error('Chat attachments are not available on this host')
      }
      const bytes = await store.readUpload(path)
      if (bytes.byteLength > ZULIP_MAX_FILE_BYTES) {
        throw new ZulipRefusal(
          'connector_refused',
          `${name} is over the ${ZULIP_MAX_FILE_BYTES / (1024 * 1024)} MiB limit for a Zulip file; nothing was posted.`
        )
      }
      return { name, bytes }
    })
  )

export const ZULIP_METHODS = [
  defineMethod({
    name: 'zulip.post',
    permission: 'workspace',
    params: ZulipPost,
    handler: async ({ callerSessionId, channel, topic, text, files }, context) => {
      const bot = callingBot(context, callerSessionId)
      const zulip = connectedZulip()
      const uploaded = await filesOf(files)
      await asZulip(() => zulip.postToChannel(bot.id, channel, topic, text ?? '', uploaded))
      return { status: 'posted' as const, place: `#${channel.replace(/^#/, '')} > ${topic}` }
    }
  }),
  defineMethod({
    name: 'zulip.reply',
    permission: 'workspace',
    params: ZulipReply,
    handler: async ({ sessionId, text, files }, context) => {
      const { runtime } = context
      const bot = runtime.bots.enabled() ? botOfSession(runtime.bots, sessionId) : null
      const paneKey = chatPaneKey(sessionId)
      const target = runtime.getExternalConversationSeam()?.replyTarget(paneKey)
      if (!bot || target?.key.source !== 'zulip' || target.bot?.botId !== bot.id) {
        throw new ZulipRefusal(
          'not_a_bot_session',
          'Run this from a bot chat a Zulip message woke.'
        )
      }
      await replyOnZulip(bot.id, paneKey, undefined, target, text ?? '', await filesOf(files))
      return { status: 'posted' as const, place: target.place, posts: 1 }
    }
  }),
  defineMethod({
    name: 'zulip.provision',
    permission: 'workspace',
    params: null,
    handler: async (_params, context) => {
      context.runtime.bots.assertEnabled()
      const zulip = connectedZulip()
      return { bots: await asZulip(() => zulip.provision()) }
    }
  }),
  defineMethod({
    name: 'zulip.callLink',
    permission: 'workspace',
    params: null,
    handler: async () => {
      const zulip = connectedZulip()
      return { url: await asZulip(() => zulip.callLink()) }
    }
  })
]
