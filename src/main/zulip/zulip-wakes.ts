// A message a bot's queue heard, as the conversation seam takes it: a mention or a 1:1 DM asks; a
// later message in a topic the bot is in follows, unless it names another bot, as a Slack thread
// reply does. A new chat starts, a linked one gets the message.
import { dirname, join } from 'node:path'
import type { ConnectorAsker } from '../../shared/connectors/connector-cloud-contract'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  zulipExternalId,
  zulipMentions,
  zulipMessagePlace,
  type ZulipMessage,
  type ZulipPlace
} from './zulip-conversation-key'
import { ZULIP_HANDLED_FILE, ZulipHandledMessages, catchUpZulipBot } from './zulip-catch-up'
import { listenToZulipQueue } from './zulip-event-queue'
import type { ZulipBotUser, ZulipRoster } from './zulip-roster'

const CONTEXT_MESSAGES = 10

/** Every bot takes its messages: those on its queue and, once it has one, those sent while this host
 *  had none. */
export async function listenAsZulipBots(
  runtime: OrcaRuntimeService,
  roster: ZulipRoster,
  options: {
    credentialPath: string
    realm: string
    signal: AbortSignal
    send: (user: ZulipBotUser, place: ZulipPlace, text: string) => Promise<void>
  }
): Promise<void> {
  const { credentialPath, realm, signal, send } = options
  const handled = await ZulipHandledMessages.load(
    join(dirname(credentialPath), ZULIP_HANDLED_FILE),
    realm,
    roster.users.size
  )
  if (signal.aborted) {
    return
  }
  for (const user of roster.users.values()) {
    const take = (message: ZulipMessage, flags: string[], missed?: { followUps: boolean }) =>
      handled
        .take(user.userId, message.id, () =>
          wakeOnZulipMessage(
            runtime,
            roster,
            user,
            message,
            flags,
            (place, text) => send(user, place, text),
            missed
          )
        )
        .catch((error: unknown) => console.warn('[zulip] could not deliver a message', error))
    void listenToZulipQueue(
      user,
      signal,
      (message, flags) => void take(message, flags),
      () => void catchUpZulipBot(user, handled, signal, take)
    )
  }
}

export async function wakeOnZulipMessage(
  runtime: OrcaRuntimeService,
  roster: ZulipRoster,
  user: ZulipBotUser,
  message: ZulipMessage,
  flags: string[],
  tell: (place: ZulipPlace, text: string) => Promise<void>,
  // Read back after a restart, not heard on the queue. Without `followUps` only a mention or a DM.
  missed?: { followUps: boolean }
): Promise<void> {
  if (roster.isBot(message.sender_id, message.sender_email)) {
    return
  }
  const place = zulipMessagePlace(message, user.userId)
  const seam = runtime.getExternalConversationSeam()
  const bot = runtime.bots.enabled()
    ? runtime.bots.list().find((entry) => entry.id === user.botId)
    : undefined
  if (!place || !seam || !bot || bot.paused) {
    return
  }
  const mentions = zulipMentions(message.content, (name) => roster.idOfName(name))
  const asked =
    mentions.has(user.userId) ||
    flags.includes('mentioned') ||
    (place.kind === 'dm' && place.userIds.length === 1 && place.userIds[0] !== user.userId)
  const key: ConversationKey = {
    source: 'zulip',
    externalId: zulipExternalId(user.userId, place)
  }
  const linked = seam.linkedChat(key, bot.id) !== null
  const another = [...mentions].some((id) => id !== user.userId && roster.ofUserId(id))
  if (!asked && !(linked && !another)) {
    return
  }
  const host = runtimeConversationHost(runtime)
  const deliveryId = `zulip:${user.userId}:${message.id}`
  if (missed) {
    // An earlier process may have taken it: its delivery receipt says so.
    const taken =
      seam.receipts.known(key, deliveryId) || seam.receipts.known(key, `${deliveryId}:start`)
    if (taken || (!asked && !missed.followUps)) {
      return
    }
    console.log(`[zulip] ${bot.name} takes missed message ${message.id}`)
  }
  const asker = await askerOf(roster, user, message, place, linked)
  if (linked) {
    const sent = await seam.send(host, key, deliveryId, { text: asker.text, asker })
    if (sent.outcome !== 'refused' || sent.reason !== 'chat_gone') {
      return sent.outcome === 'refused' ? tellNotTaken(tell, place, sent.reason) : undefined
    }
  }
  const { initial } = await seam.start(host, key, `${deliveryId}:start`, {
    agent: bot.agent,
    target: { kind: 'bot', botId: bot.id },
    prompt: asker.text,
    asker
  })
  if (initial.outcome === 'refused') {
    console.warn(`[zulip] ${bot.name} refused a start: ${initial.reason}`)
    await tellNotTaken(tell, place, initial.reason)
  }
}

/** A refused message is never answered otherwise; a reused delivery id is a replay already handled. */
async function tellNotTaken(
  tell: (place: ZulipPlace, text: string) => Promise<void>,
  place: ZulipPlace,
  reason: string
): Promise<void> {
  if (reason !== 'delivery_id_reused') {
    await tell(
      place,
      `I couldn't take that just now (${reason.replaceAll('_', ' ')}). Please ask again in a bit.`
    )
  }
}

/** Who asked, where; a new chat in a topic also reads the topic's last messages before it. */
async function askerOf(
  roster: ZulipRoster,
  user: ZulipBotUser,
  message: ZulipMessage,
  place: ZulipPlace,
  linked: boolean
): Promise<ConnectorAsker> {
  const context =
    linked || place.kind !== 'topic' ? [] : await topicBefore(roster, user, message, place)
  const channel =
    typeof message.display_recipient === 'string' ? message.display_recipient : undefined
  return {
    userId: String(message.sender_id),
    name: message.sender_full_name,
    role: roster.isOwner(message.sender_id) ? 'owner' : 'member',
    place:
      place.kind === 'topic'
        ? { kind: 'channel', id: `#${channel ?? place.streamId} > ${place.topic}` }
        : {
            kind: place.userIds.length === 1 ? 'direct_message' : 'group_message',
            id: `dm:${place.userIds.join(',')}`
          },
    text: message.content.trim() || '(no words)',
    context,
    messageRef: `zulip:${message.id}`
  }
}

async function topicBefore(
  roster: ZulipRoster,
  user: ZulipBotUser,
  message: ZulipMessage,
  place: Extract<ZulipPlace, { kind: 'topic' }>
): Promise<ConnectorAsker['context']> {
  const read = await user.api
    .call<{ messages: ZulipMessage[] }>('GET', '/messages', {
      anchor: message.id,
      num_before: CONTEXT_MESSAGES,
      num_after: 0,
      include_anchor: false,
      apply_markdown: false,
      narrow: [
        { operator: 'channel', operand: place.streamId },
        { operator: 'topic', operand: place.topic }
      ]
    })
    .catch(() => null)
  if (!read) {
    return [{ kind: 'unreadable' }]
  }
  return read.messages.map((earlier) =>
    roster.isBot(earlier.sender_id, earlier.sender_email)
      ? { kind: 'bot' as const, name: earlier.sender_full_name, text: earlier.content }
      : {
          kind: 'earlier' as const,
          userId: String(earlier.sender_id),
          name: earlier.sender_full_name,
          text: earlier.content
        }
  )
}
