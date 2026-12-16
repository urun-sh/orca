// The actions route's Slack verbs on a bot's own app: post (by ref or in its conversation), react,
// read, and capabilities. Every other verb is refused as unsupported, which the bot reads in words.
import {
  formatConnectorRef,
  parseConnectorRef,
  type ConnectorActionRequest,
  type ConnectorActionResponse,
  type ConnectorRef
} from '@orca-cloud/connector-contract'
import type { SlackAppConfig } from './dropin-config.js'
import type { ConnectorSlackOutbound } from './connector-slack-outbound.js'
import type { PostState } from './dropin-store.js'
import type { SlackAppIdentity } from './slack-app-registry.js'
import { newOpaqueId } from './slack-intake.js'
import type { SlackPostQueue } from './slack-post-queue.js'
import type { SlackCall } from './slack-web-api.js'

const READ_LIMIT = 50
const LABEL_CHARS = 80
const BOT_VERB = { status: 'yes', actor: 'bot' } as const

type SlackActionDeps = {
  slackApp: SlackAppConfig
  identity: SlackAppIdentity
  posts: SlackPostQueue
  outbound: ConnectorSlackOutbound
  call: SlackCall
}

const refuse = (refusal: string, message: string): ConnectorActionResponse => ({ ok: false, refusal: refusal.slice(0, 64), message })

export async function slackAction(deps: SlackActionDeps, action: ConnectorActionRequest): Promise<ConnectorActionResponse> {
  const { slackApp, identity, call } = deps
  if (action.verb === 'capabilities') {
    return {
      ok: true,
      result: {
        sources: [
          {
            source: 'slack',
            workspace: { ref: formatConnectorRef({ source: 'slack', workspaceId: identity.teamId, containerId: 'workspace' }), label: identity.teamName },
            verbs: { reply: BOT_VERB, post: BOT_VERB, react: BOT_VERB, read: BOT_VERB }
          }
        ]
      }
    }
  }
  const postKey = `action:${action.botId}:${action.args.postId ?? newOpaqueId()}`
  if (action.verb === 'reply') {
    if (!action.conversation || !action.args.text) return refuse('invalid_args', 'reply needs its conversation and text.')
    const state = await deps.outbound.postInConversation(action.conversation.externalId, postKey, action.args.text)
    if (!state) return refuse('not_found', 'This conversation is not one the self-hosted connector serves.')
    return postAnswer(state, null)
  }
  if (action.verb !== 'post' && action.verb !== 'react' && action.verb !== 'read') {
    return refuse('unsupported', `The self-hosted connector does not take ${action.verb} yet.`)
  }
  const ref = action.ref ? parseConnectorRef(action.ref) : null
  if (!ref || ref.source !== 'slack' || ref.workspaceId !== identity.teamId) {
    return refuse('bad_ref', `Name the place as a Slack ref in this bot's workspace (slack:${identity.teamId}:<channel>[:<thread>]).`)
  }
  if (action.verb === 'post') {
    if (!action.args.text) return refuse('invalid_args', 'post needs text.')
    const threadTs = ref.threadId ?? ref.messageId ?? ''
    const state = await deps.posts.post({ key: postKey, appId: slackApp.appId, channel: ref.containerId, threadTs, text: action.args.text })
    return postAnswer(state, ref)
  }
  if (action.verb === 'react') {
    if (!ref.messageId || !action.args.emoji) return refuse('invalid_args', 'react needs a message ref and an emoji.')
    const name = action.args.emoji.replaceAll(':', '')
    const reacted = await call(action.args.remove ? 'reactions.remove' : 'reactions.add', slackApp.botToken, {
      channel: ref.containerId,
      timestamp: ref.messageId,
      name
    })
    if (!reacted.ok && reacted.error !== 'already_reacted' && reacted.error !== 'no_reaction') {
      return refuse(reacted.error, `Slack refused the reaction: ${reacted.error}.`)
    }
    return { ok: true, result: { target: { ref: formatConnectorRef(ref), label: '' } } }
  }
  return readMessages(deps, ref, action.args.limit ?? READ_LIMIT)
}

function postAnswer(state: PostState, ref: ConnectorRef | null): ConnectorActionResponse {
  if (state.state === 'failed') return refuse('post_failed', 'Slack would not take this post.')
  if (!ref) return { ok: true, result: state.state === 'sent' ? {} : { queued: true } }
  if (state.state === 'sent' && state.messageTs) {
    const posted = { ...ref, ...(ref.threadId || ref.messageId ? { threadId: ref.threadId ?? ref.messageId } : {}), messageId: state.messageTs }
    return { ok: true, result: { target: { ref: formatConnectorRef(posted), label: '' } } }
  }
  return { ok: true, result: { target: { ref: formatConnectorRef(ref), label: '' }, queued: true } }
}

async function readMessages(deps: SlackActionDeps, ref: ConnectorRef, limit: number): Promise<ConnectorActionResponse> {
  const thread = ref.threadId ?? ref.messageId
  const read = await deps.call(thread ? 'conversations.replies' : 'conversations.history', deps.slackApp.botToken, {
    channel: ref.containerId,
    limit,
    ...(thread ? { ts: thread } : {})
  })
  if (!read.ok) return refuse(read.error, `Slack would not read it: ${read.error}.`)
  const messages = Array.isArray(read.data.messages) ? (read.data.messages as Record<string, unknown>[]) : []
  return {
    ok: true,
    result: {
      target: { ref: formatConnectorRef(ref), label: '' },
      messages: messages.map((message) => {
        const ts = String(message.ts ?? '')
        const threadTs = typeof message.thread_ts === 'string' && message.thread_ts !== ts ? message.thread_ts : undefined
        const text = String(message.text ?? '')
        return {
          ref: formatConnectorRef({ source: 'slack', workspaceId: ref.workspaceId, containerId: ref.containerId, ...(threadTs ? { threadId: threadTs } : {}), messageId: ts }),
          label: text.slice(0, LABEL_CHARS),
          author: String(message.user ?? message.bot_id ?? ''),
          text,
          at: Math.round(Number(ts) * 1000) || 0
        }
      })
    }
  }
}
