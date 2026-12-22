// A Zulip conversation as Orca keys it: one bot user in one topic or direct message, like Slack's
// `team:channel:thread:botUser`, so each bot keeps its own chat for the same topic.

/** Where a conversation is: a channel's topic, or a DM with everyone in it but the bot. */
export type ZulipPlace =
  | { kind: 'topic'; streamId: number; topic: string }
  | { kind: 'dm'; userIds: number[] }

/** `<botUserId>:topic:<streamId>:<topic>` or `<botUserId>:dm:<id,id>`; the topic goes last, whole. */
export function zulipExternalId(botUserId: number, place: ZulipPlace): string {
  return place.kind === 'topic'
    ? `${botUserId}:topic:${place.streamId}:${place.topic}`
    : `${botUserId}:dm:${[...place.userIds].sort((a, b) => a - b).join(',')}`
}

const ID = /^\d+$/

export function parseZulipExternalId(
  externalId: string
): { botUserId: number; place: ZulipPlace } | null {
  const [bot, kind, ...rest] = externalId.split(':')
  if (!bot || !ID.test(bot)) {
    return null
  }
  const botUserId = Number(bot)
  if (kind === 'topic') {
    const [stream, ...topic] = rest
    return stream && ID.test(stream) && topic.length > 0
      ? { botUserId, place: { kind: 'topic', streamId: Number(stream), topic: topic.join(':') } }
      : null
  }
  if (kind === 'dm' && rest.length === 1 && rest[0]) {
    const ids = rest[0].split(',')
    return ids.every((id) => ID.test(id))
      ? { botUserId, place: { kind: 'dm', userIds: ids.map(Number) } }
      : null
  }
  return null
}

/** A message as Zulip's event queue and GET /messages give it (apply_markdown off: raw Markdown). */
export type ZulipMessage = {
  id: number
  sender_id: number
  sender_full_name: string
  sender_email: string
  type: 'stream' | 'private'
  stream_id?: number
  subject: string
  display_recipient: string | { id: number; full_name: string }[]
  content: string
  timestamp: number
}

/** Where a message the bot received sits, from the bot's side. */
export function zulipMessagePlace(message: ZulipMessage, botUserId: number): ZulipPlace | null {
  if (message.type === 'stream') {
    return message.stream_id === undefined
      ? null
      : { kind: 'topic', streamId: message.stream_id, topic: message.subject }
  }
  if (typeof message.display_recipient === 'string') {
    return null
  }
  const userIds = message.display_recipient.map((user) => user.id).filter((id) => id !== botUserId)
  return { kind: 'dm', userIds: userIds.length > 0 ? userIds : [botUserId] }
}

// `@**Name**` or `@**Name|42**`; a silent `@_**Name**` notifies no one, so it never matches.
const MENTION = /@\*\*([^*|]+?)(?:\|(\d+))?\*\*/g

/** Who a message's raw Markdown @-mentions, by user id; a bare name resolves through `idOfName`. */
export function zulipMentions(
  content: string,
  idOfName: (name: string) => number | undefined
): Set<number> {
  const ids = new Set<number>()
  for (const [, name, id] of content.matchAll(MENTION)) {
    const resolved = id ? Number(id) : idOfName(name!.trim())
    if (resolved !== undefined) {
      ids.add(resolved)
    }
  }
  return ids
}
