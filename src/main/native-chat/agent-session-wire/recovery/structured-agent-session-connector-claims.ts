import type { AgentJournalConnectorClaim } from '../../../../shared/agent-session/journal/agent-journal-bot-message-fields'
import type { AgentJournalMessageItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import type { JournalConnectorReplyCut } from '../../../../shared/agent-session/journal/journal-connector-reply'

/** What a continuation about to be sent for a cut claims of the connector requests the cut owed
 *  (Phase 1): the reply outbox's recovery answers it, when connectors run. */
export type ConnectorClaimSource = (
  sessionId: string,
  cut: JournalConnectorReplyCut
) => Promise<AgentJournalConnectorClaim | undefined>

/** The conversation that heard the cut turn and takes its answer itself, not through the outbox. */
export type ContinuedConversationSource = (
  sessionId: string,
  cutTurnId: string
) => Promise<AgentJournalMessageItem['connectorConversation']>

/** What a continuation of a cut carries for connectors. */
export type ConnectorContinuation = Pick<
  AgentJournalMessageItem,
  'connectorClaim' | 'connectorConversation'
>

let claims: ConnectorClaimSource | null = null
let conversations: ContinuedConversationSource | null = null

/** The running connectors' claim source; null when they stop. */
export function setConnectorClaimSource(next: ConnectorClaimSource | null): void {
  claims = next
}

export function setContinuedConversationSource(next: ContinuedConversationSource | null): void {
  conversations = next
}

/** Never holds up a continuation: a source that is off or fails adds nothing, and the cut's
 *  requests end as their cut does. */
export async function connectorContinuationOf(
  sessionId: string,
  cut: JournalConnectorReplyCut
): Promise<ConnectorContinuation> {
  const read = async <T>(what: string, from: () => Promise<T> | undefined) => {
    try {
      return await from()
    } catch (error) {
      console.warn(`[agent-session] ${what} for a continuation failed`, error)
      return undefined
    }
  }
  const connectorClaim = await read('claiming connector requests', () => claims?.(sessionId, cut))
  const connectorConversation = await read('reading the conversation of a cut turn', () =>
    conversations?.(sessionId, cut.turnId)
  )
  return {
    ...(connectorClaim ? { connectorClaim } : {}),
    ...(connectorConversation ? { connectorConversation } : {})
  }
}
