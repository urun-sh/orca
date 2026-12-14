// Mail for a chat on a live call waits in the mailbox (see botMailOwner's mailHeld); when the call
// ends this records how long it waited, then has the chat's mail lanes look again, oldest first.
import { getStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import { structuredSessionOwnedMailboxes } from '../runtime/orchestration/mailbox/routing/structured-session-mail-target'
import { startSpan } from '../observability/tracer'
import { onLiveCallEnd } from './voice-call-hosts'

// A call holds a handful of mails; a pile this deep is already past telling anyone apart.
const REPORT_LIMIT = 200

export type CallMailRuntime = {
  getExistingOrchestrationDb: () => OrchestrationDb | null
  redriveStructuredSessionMail: (sessionId: string) => void
}

/** Records one `agentSession.call-defer` span and log line per mail the call kept out of the chat. */
export function reportCallDeferredMail(
  db: OrchestrationDb,
  mailboxes: readonly string[],
  sessionId: string,
  since: number,
  now: number
): number {
  let deferred = 0
  for (const mailbox of mailboxes) {
    for (const message of db.getUndeliveredUnreadMessages(mailbox, undefined, {
      limit: REPORT_LIMIT
    })) {
      const arrived = Date.parse(message.created_at)
      const heldMs = Math.max(0, now - (Number.isNaN(arrived) ? since : Math.max(arrived, since)))
      startSpan('agentSession.call-defer', {
        attributes: {
          kind: message.type,
          held_ms: heldMs,
          'agent_session.id': sessionId,
          'mail.mailbox': mailbox
        }
      }).end()
      console.warn(
        `[voice] call-defer: ${message.type} mail for ${sessionId} (${mailbox}) held ${heldMs} ms by a live call`
      )
      deferred += 1
    }
  }
  return deferred
}

/** The chat's call ended: report what it held, then deliver it. */
export function releaseCallMail(
  runtime: CallMailRuntime,
  sessionId: string,
  since: number,
  now = Date.now()
): void {
  try {
    const db = runtime.getExistingOrchestrationDb()
    if (db) {
      reportCallDeferredMail(
        db,
        structuredSessionOwnedMailboxes(sessionId, db),
        sessionId,
        since,
        now
      )
    }
  } catch (error) {
    console.warn('[voice] could not record the mail a call held', sessionId, error)
  }
  runtime.redriveStructuredSessionMail(sessionId)
  getStructuredAgentSessionHost()?.wakeQueuedMessages(sessionId)
}

let stopWatching: (() => void) | null = null

/** Releases a chat's held mail whenever its call ends; one watcher per process. */
export function releaseMailWhenCallsEnd(runtime: CallMailRuntime): void {
  stopWatching?.()
  stopWatching = onLiveCallEnd((sessionId, since) => releaseCallMail(runtime, sessionId, since))
}
