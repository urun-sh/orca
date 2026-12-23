import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { answersThroughOutbox } from '../../shared/agent-session/journal/journal-connector-reply'
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  setConnectorClaimSource,
  setContinuedConversationSource,
  type ConnectorClaimSource
} from '../native-chat/agent-session-wire/recovery/structured-agent-session-connector-claims'
import type { ConversationChat } from './external-conversation-chat'
import { turnOpenerOf } from './external-conversation-ended-turn'
import {
  findLinksForSession,
  type ExternalConversationLinkStore,
  type LinkedConversation
} from './external-conversation-links'
import { conversationHeardTurn } from './external-conversation-restart-cuts'

/** What a restart or usage-limit continuation carries for connectors, while they run: the reply
 *  outbox's claim on the cut's requests, and the conversation that still owes an answer. */
export function installContinuationSources(
  store: ExternalConversationLinkStore,
  claim: ConnectorClaimSource,
  signal: AbortSignal
): void {
  setConnectorClaimSource(claim)
  setContinuedConversationSource(async (sessionId, cutTurnId) => {
    const chat = getStructuredAgentSessionHost()
    const linked = findLinksForSession(store, sessionId)
    return chat ? continuedConversation(chat, linked, sessionId, cutTurnId) : undefined
  })
  signal.addEventListener('abort', () => {
    setConnectorClaimSource(null)
    setContinuedConversationSource(null)
  })
}

/** Which turns answered deliveries is kept only in memory, so a continuation names its cut turn's
 *  conversation in the journal: its resumed turn stays that conversation's. Slack's answers go
 *  through the reply outbox, which claims them. */
async function continuedConversation(
  chat: Pick<ConversationChat, 'journalReads'>,
  linked: readonly LinkedConversation[],
  sessionId: string,
  cutTurnId: string
): Promise<AgentJournalMessageItem['connectorConversation']> {
  const answered = linked.filter(({ link }) => !answersThroughOutbox(link.source))
  if (answered.length === 0) {
    return undefined
  }
  // A send cut before any turn took it opens its own turn.
  const opener =
    (await turnOpenerOf(chat, sessionId, cutTurnId)) ??
    (await turnOpenerOf(chat, sessionId, agentJournalSubmissionKey(cutTurnId)))
  const link = answered.find((conversation) => conversationHeardTurn(conversation, opener))?.link
  return link && { source: link.source, externalId: link.externalId }
}
