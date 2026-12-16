// A Slack message for a bot becomes a delivery for the machine hosting it: a start for a new thread,
// a send for one the bot already answers in. Who may ask is the bot's own list (owner, members).
import { randomBytes } from 'node:crypto'
import {
  BARE_MENTION_TEXT,
  CONNECTOR_LIMITS,
  formatConnectorRef,
  type ConnectorAsker,
  type ConnectorContextItem
} from '@orca-cloud/connector-contract'
import type { SlackAppConfig } from './dropin-config.js'
import type { DropinStore, StoredConversation, StoredDelivery } from './dropin-store.js'
import { findBotHost, type ConnectorBot } from './connector-machine-state.js'
import type { PollWaiters } from './poll-waiters.js'
import type { SlackAppIdentity, SlackAppRegistry } from './slack-app-registry.js'
import type { SlackEventsPayload } from './slack-socket-mode.js'
import type { SlackCall } from './slack-web-api.js'

// Subtypes that are still a person writing; edits, joins and the like are not requests.
const MESSAGE_SUBTYPES: readonly (string | undefined)[] = [undefined, 'file_share', 'thread_broadcast']
const EARLIER_MESSAGES = 20

export function newOpaqueId(): string {
  return randomBytes(12).toString('base64url')
}

// The machine reads a bot's place as ['bot', botId], base64url JSON (connector-places on the machine).
export function botPlaceId(botId: string): string {
  return Buffer.from(JSON.stringify(['bot', botId])).toString('base64url')
}

function placeKind(channel: string, channelType: unknown): ConnectorAsker['place']['kind'] {
  if (channelType === 'im' || channel.startsWith('D')) return 'direct_message'
  if (channelType === 'mpim') return 'group_message'
  if (channelType === 'group') return 'private_channel'
  if (channelType === 'channel') return 'public_channel'
  return 'channel'
}

/** The words a person wrote to the bot: its own mention dropped, Slack's three escapes undone. */
export function requestWords(text: string, botUserId: string): string {
  return text
    .replaceAll(`<@${botUserId}>`, '')
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
    .trim()
}

type SlackMessage = {
  type: string
  user: string
  channel: string
  ts: string
  threadTs: string | undefined
  text: string
  channelType: unknown
}

function messageOf(event: Record<string, unknown>): SlackMessage | null {
  const { type, user, channel, ts, text } = event
  if (type !== 'app_mention' && type !== 'message') return null
  if (!MESSAGE_SUBTYPES.includes(event.subtype as string | undefined)) return null
  // Bots, this app included, never ask through the drop-in.
  if (event.bot_id !== undefined) return null
  if (typeof user !== 'string' || typeof channel !== 'string' || typeof ts !== 'string') return null
  return {
    type,
    user,
    channel,
    ts,
    threadTs: typeof event.thread_ts === 'string' ? event.thread_ts : undefined,
    text: typeof text === 'string' ? text : '',
    channelType: event.channel_type
  }
}

export class SlackIntake {
  constructor(
    private readonly store: DropinStore,
    private readonly apps: SlackAppRegistry,
    private readonly waiters: PollWaiters,
    private readonly call: SlackCall,
    private readonly ownerSlackUsers: readonly string[],
    private readonly now: () => number = Date.now
  ) {}

  async onEvents(app: SlackAppConfig, payload: SlackEventsPayload): Promise<void> {
    const identity = this.apps.identity(app.appId)
    const message = payload.event ? messageOf(payload.event) : null
    if (!identity || !message || message.user === identity.botUserId) return
    // A mention arrives as both app_mention and message, and Slack retries unacknowledged events.
    if (!this.store.firstSight(`msg:${app.appId}:${message.channel}:${message.ts}`, this.now())) return
    const isDm = placeKind(message.channel, message.channelType) === 'direct_message'
    const mentioned = message.type === 'app_mention' || message.text.includes(`<@${identity.botUserId}>`)
    const existing = this.store.conversationByThread(app.appId, message.channel, message.threadTs ?? (isDm ? '' : message.ts))
    if (!existing && !mentioned && !isDm) return
    const host = findBotHost(this.store, app.bot)
    if (!host) {
      console.warn(JSON.stringify({ event: 'bot_not_hosted', app: app.appId, bot: app.bot }))
      return
    }
    const role = this.ownerSlackUsers.includes(message.user)
      ? 'owner'
      : host.bot.slackMembers.includes(message.user)
        ? 'member'
        : null
    if (!role) {
      console.log(JSON.stringify({ event: 'asker_not_allowed', app: app.appId, user: message.user }))
      return
    }
    const words = requestWords(message.text, identity.botUserId)
    const asker: ConnectorAsker = {
      userId: message.user,
      role,
      place: { kind: placeKind(message.channel, message.channelType), id: message.channel },
      text: words || BARE_MENTION_TEXT,
      context: [],
      messageRef: formatConnectorRef({
        source: 'slack',
        workspaceId: identity.teamId,
        containerId: message.channel,
        ...(message.threadTs && message.threadTs !== message.ts ? { threadId: message.threadTs } : {}),
        messageId: message.ts
      })
    }
    if (existing) {
      this.queue(host.machine, existing, {
        kind: 'send',
        text: asker.text,
        asker,
        ...(words ? {} : { bareMention: true }),
        ...(mentioned ? { mentioned: true } : {})
      })
      return
    }
    const conversation: StoredConversation = {
      externalId: newOpaqueId(),
      appId: app.appId,
      teamId: identity.teamId,
      channel: message.channel,
      threadTs: message.threadTs ?? (isDm ? '' : message.ts),
      botId: host.bot.id
    }
    if (message.threadTs && message.threadTs !== message.ts) {
      asker.context = await this.earlierInThread(app, identity, message)
    }
    this.startIn(host, conversation, asker, !words)
  }

  /** A send whose chat is gone on the machine: the thread gets a new conversation and starts over. */
  restartGoneChat(delivery: StoredDelivery): void {
    const conversation = this.store.conversation(delivery.externalId)
    const asker = delivery.body.asker as ConnectorAsker | undefined
    if (!conversation || !asker || delivery.body.kind !== 'send') return
    const app = this.apps.app(conversation.appId)
    const host = app ? findBotHost(this.store, app.bot) : null
    if (!host) return
    this.startIn(host, { ...conversation, externalId: newOpaqueId() }, asker, delivery.body.bareMention === true)
  }

  private startIn(host: { machine: string; bot: ConnectorBot }, conversation: StoredConversation, asker: ConnectorAsker, bare: boolean): void {
    this.store.saveConversation(conversation, this.now())
    this.queue(host.machine, conversation, {
      kind: 'start',
      agent: host.bot.agent,
      placeId: botPlaceId(host.bot.id),
      prompt: asker.text,
      asker,
      ...(bare ? { bareMention: true } : {})
    })
  }

  private queue(machine: string, conversation: StoredConversation, fields: Record<string, unknown>): void {
    const now = this.now()
    const deliveryId = newOpaqueId()
    const expiresAt = now + CONNECTOR_LIMITS.requestWaitMs
    this.store.addDelivery(
      {
        deliveryId,
        machine,
        externalId: conversation.externalId,
        expiresAt,
        body: {
          deliveryId,
          expiresAt,
          conversation: { source: 'slack', externalId: conversation.externalId },
          askedAt: now,
          ...fields
        }
      },
      now
    )
    console.log(JSON.stringify({ event: 'delivery_queued', kind: fields.kind, machine, conversation: conversation.externalId }))
    this.waiters.notify(machine)
  }

  private async earlierInThread(app: SlackAppConfig, identity: SlackAppIdentity, message: SlackMessage): Promise<ConnectorContextItem[]> {
    const read = await this.call('conversations.replies', app.botToken, {
      channel: message.channel,
      ts: message.threadTs,
      limit: EARLIER_MESSAGES + 1
    })
    if (!read.ok || !Array.isArray(read.data.messages)) {
      return [{ kind: 'unreadable' }]
    }
    return (read.data.messages as Record<string, unknown>[])
      .filter((earlier) => earlier.ts !== message.ts && typeof earlier.text === 'string' && earlier.text !== '')
      .slice(-EARLIER_MESSAGES)
      .map((earlier) => ({
        kind: 'earlier' as const,
        userId: String(earlier.user ?? earlier.bot_id ?? 'unknown'),
        text: requestWords(String(earlier.text), identity.botUserId)
      }))
  }
}
