import { expect, it } from 'vitest'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { ChatTurns } from './external-conversation-chat-turns'
import type { EndedChatTurn } from './external-conversation-ended-turn'
import type { ConversationEvent } from './external-conversation-events'

const dm = { source: 'zulip' as const, externalId: '36:dm:35' }
const link: ExternalConversationLink = {
  ...dm,
  sessionId: 'chat-1',
  agent: 'claude',
  paneKey: 'pane',
  bot: { kind: 'bot', botId: 'ceo' },
  createdAt: 0
}

function opener(conversation: { source: string; externalId: string } | undefined) {
  return {
    itemId: 'card',
    revision: 0,
    sequence: 3,
    observedAt: 3,
    body: {
      kind: 'message',
      role: 'user',
      origin: 'connector',
      blocks: [{ type: 'text', text: 'reply with exactly: dm ok' }],
      ...(conversation ? { connectorConversation: conversation } : {})
    }
  } satisfies NonNullable<EndedChatTurn['opener']>
}

// After a restart the host redelivers the kept card; this process never marked it as a delivery.
async function endAfterRestart(turn: EndedChatTurn): Promise<ConversationEvent[]> {
  const events: ConversationEvent[] = []
  const chats = new ChatTurns({
    setTimer: () => ({ cancel: () => {} }),
    now: () => 10,
    workerActivities: async () => null,
    linkedFor: () => ({ link, workspace: { worktreeId: 'wt', sshHostId: null } }),
    emit: (event) => events.push(event),
    readHookRow: () => null,
    pendingPrompt: () => null,
    chatTurnOrigin: () => 'local',
    chatTurnDelivered: () => false,
    chatTurnDelivery: () => undefined,
    chatTurnWaiting: () => false,
    runningTurnReported: () => false,
    workLinks: async () => [],
    promptsAudience: () => true,
    turnOpener: () => null,
    keepAdoptedTurn: () => {}
  })
  chats.news({
    kind: 'turn-ended',
    sessionId: link.sessionId,
    outcome: 'success',
    readTurn: async () => turn,
    at: 10
  })
  // Either way the turn ends once: with its answer, or as Orca's turn, telling only how it went.
  await expect.poll(() => events.length).toBe(1)
  return events
}

it('posts the answer to a delivery a restart kept queued and the next start ran', async () => {
  const events = await endAfterRestart({
    lastAssistantMessage: 'dm ok',
    opener: opener(dm),
    stamps: []
  })
  expect(events).toMatchObject([
    { kind: 'turn-ended', conversation: dm, origin: 'delivery', lastAssistantMessage: 'dm ok' }
  ])
})

it('keeps a turn stamped by another conversation out of this one', async () => {
  const events = await endAfterRestart({
    lastAssistantMessage: 'not yours',
    opener: opener({ source: 'zulip', externalId: '37:dm:35' }),
    stamps: []
  })
  expect(events.some((event) => 'lastAssistantMessage' in event)).toBe(false)
})
