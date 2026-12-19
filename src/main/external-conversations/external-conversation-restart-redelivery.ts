// A connector's message a restart kept queued (its send cut short, or its drain cancelled at quit)
// waits behind the restart's pause until its asker writes again, which they don't while they wait
// on the answer. Once this start's own continuations settled, each linked chat holding one sends
// its oldest such message; that turn lifts the pause, so the rest follow it in order.

import { parseAgentSessionOperationTimestamp } from '../../shared/agent-session/lifecycle/operations/agent-session-host-authority'
import {
  queuePauseHolding,
  type DerivedQueuePause
} from '../native-chat/agent-session-journal/queued-messages/queued-message-pause'
import type { QueuedMessageRow } from '../native-chat/agent-session-journal/queued-messages/queued-message-table'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-host'
import { callerFor, chatIsIdle, envelope } from './external-conversation-chat'
import { deliveredFrom } from './external-conversation-turn-opener'
import {
  findLinksForSession,
  type ExternalConversationLinkStore,
  type LinkedConversation
} from './external-conversation-links'

/** An older message is left to its asker: an answer that late is not the one they wait on. */
export const RESTART_REDELIVERY_WINDOW_MS = 60 * 60 * 1000

export type RestartRedeliveryDeps = {
  /** Chats holding a waiting connector message, read without opening them. */
  waitingChats: () => Promise<string[]>
  linksFor: (sessionId: string) => readonly LinkedConversation[]
  /** Opens the chat, which marks its restart pause, and reads its queue. */
  queue: (sessionId: string) => Promise<{
    cards: readonly QueuedMessageRow[]
    pauses: readonly DerivedQueuePause[]
    idle: boolean
  }>
  send: (linked: LinkedConversation, messageId: string) => Promise<unknown>
  startedAt: number
}

/** The messages sent again, one per chat. */
export async function redeliverRestartKept(deps: RestartRedeliveryDeps): Promise<string[]> {
  const sent: string[] = []
  for (const sessionId of await deps.waitingChats()) {
    const links = deps.linksFor(sessionId)
    if (links.length === 0) {
      continue
    }
    try {
      const kept = await oldestKept(deps, sessionId, links)
      if (kept) {
        await deps.send(kept.linked, kept.messageId)
        sent.push(kept.messageId)
      }
    } catch (error) {
      console.warn('[connector] could not send a message a restart kept queued', sessionId, error)
    }
  }
  return sent
}

async function oldestKept(
  deps: RestartRedeliveryDeps,
  sessionId: string,
  links: readonly LinkedConversation[]
): Promise<{ linked: LinkedConversation; messageId: string } | null> {
  const { cards, pauses, idle } = await deps.queue(sessionId)
  // A running turn (this start's continuation) takes the queue next on its own.
  if (!idle) {
    return null
  }
  for (const card of cards) {
    const linked = links.find(({ link }) => deliveredFrom(link, card.body))
    const at = parseAgentSessionOperationTimestamp(card.messageId)
    if (
      linked &&
      at !== null &&
      at >= deps.startedAt - RESTART_REDELIVERY_WINDOW_MS &&
      heldOnlyByRestart(pauses, card)
    ) {
      return { linked, messageId: card.messageId }
    }
  }
  return null
}

/** A person's Stop, a failed turn or a clear still holds the message: only they can send it. */
function heldOnlyByRestart(pauses: readonly DerivedQueuePause[], card: QueuedMessageRow): boolean {
  const holding = pauses.filter((pause) => queuePauseHolding([pause], card))
  return holding.length > 0 && holding.every((pause) => pause.reason === 'restarted')
}

/** Once the launch continuation settled, linked chats send what the restart kept queued. */
export function redeliverAfterRestart(
  store: ExternalConversationLinkStore,
  launch: { continued: Promise<unknown> } | undefined,
  signal: AbortSignal
): void {
  void launch?.continued
    .then(async () => {
      const host = getStructuredAgentSessionHost()
      if (host && !signal.aborted) {
        await redeliverRestartKept(
          hostRedeliveryDeps(
            host,
            (sessionId) => findLinksForSession(store, sessionId),
            Math.trunc(performance.timeOrigin),
            signal
          )
        )
      }
    })
    .catch((error: unknown) => {
      console.warn('[connector] sending messages a restart kept queued failed', error)
    })
}

export function hostRedeliveryDeps(
  host: StructuredAgentSessionHost,
  linksFor: RestartRedeliveryDeps['linksFor'],
  startedAt: number,
  signal: AbortSignal
): RestartRedeliveryDeps {
  return {
    waitingChats: async () => {
      const read = await host.deps.journalDatabase.readers.database({ kind: 'connector-waiting' })
      return read.kind === 'sessions' ? read.sessionIds : []
    },
    linksFor,
    queue: async (sessionId) => {
      const { queuedMessages } = (await host.conversation(sessionId)).journal
      const [cards, pauses] = await Promise.all([queuedMessages.list(), queuedMessages.pauses()])
      return { cards, pauses, idle: chatIsIdle(host, sessionId) }
    },
    send: async ({ link }, messageId) => {
      const mutation = envelope(host, link, 'agentSession.queuedMessageSend', { messageId })
      if (mutation && !signal.aborted) {
        await host.queuedMessageSend(callerFor(link), { envelope: mutation, messageId })
      }
    },
    startedAt
  }
}
