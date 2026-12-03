// The delete half of a retention run: stale sessions through the record store, so the in-memory
// record state and tabs forget with the rows, then their journal rows page by bounded page, so
// the run can hand the file to VACUUM.

import type { JournalSqlMaintenance, JournalSqlMaintenanceResult } from './journal-sql-maintenance'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import { agentSessionLeaseIsReleased } from '../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import { agentSessionRecordLastUsedAt } from '../../runtime/agent-session/records/agent-session-record-forget'
import { isDiscardPage, isForgottenRead } from './journal-retention-state'

/** Chat-discard pages are bounded; this only bounds a pathological loop that never drains. */
const MAX_DISCARD_PAGES = 200_000
/** Short writer-lock windows on the discard pages are survived with jitter, not failed runs. */
export const RETENTION_LOCK_RETRIES = 5

/** What a retention run needs from the host to delete chats without yanking live state. */
export type JournalRetentionHost = {
  serialize: <T>(sessionId: string, task: () => Promise<T>) => Promise<T>
  hasSession: (sessionId: string) => boolean
  isSessionTabVisible: (sessionId: string) => boolean
  setSessionTabVisibility: (sessionId: string, visible: boolean) => Promise<void> | void
  deps: {
    store: {
      /** The store's own in-memory records: the authority a forget must agree with. */
      listRecords: () => readonly AgentSessionRecord[]
      forgetIdleChat: (
        forget: { sessionId: string; location: AgentSessionRecord['location']; idleBefore: number },
        stillWanted: () => Promise<boolean>
      ) => Promise<boolean>
    }
    hasOpenDispatch?: (record: Pick<AgentSessionRecord, 'sessionId' | 'location'>) => boolean
  }
}

export async function forgetIdleSessions(
  host: JournalRetentionHost,
  maintain: (
    operation: JournalSqlMaintenance,
    retries: number
  ) => Promise<JournalSqlMaintenanceResult>,
  cutoff: number
): Promise<number> {
  const deleted = await forgetCandidates(host, cutoff)
  await drainForgottenPages(maintain)
  return deleted
}

/** Through the record store, so the in-memory record state and tabs forget with the rows. */
async function forgetCandidates(host: JournalRetentionHost, cutoff: number): Promise<number> {
  const stale = host.deps.store
    .listRecords()
    .filter(
      (record) =>
        agentSessionRecordLastUsedAt(record) < cutoff &&
        agentSessionLeaseIsReleased(record.lease) &&
        record.lastTurn?.state !== 'open'
    )
  let deleted = 0
  for (const record of stale) {
    const forgotten = await host.serialize(record.sessionId, async () => {
      if (host.hasSession(record.sessionId) || host.deps.hasOpenDispatch?.(record)) {
        return false
      }
      const tabShown = host.isSessionTabVisible(record.sessionId)
      const forgot = await host.deps.store.forgetIdleChat(
        { sessionId: record.sessionId, location: record.location, idleBefore: cutoff },
        async () => agentSessionRecordLastUsedAt(record) < cutoff
      )
      if (forgot && tabShown) {
        await host.setSessionTabVisibility(record.sessionId, false)
      }
      return forgot
    })
    if (forgotten) {
      deleted += 1
    }
  }
  return deleted
}

/** Every forgotten chat's rows, page by bounded page, so this run can hand the file to VACUUM. */
async function drainForgottenPages(
  maintain: (
    operation: JournalSqlMaintenance,
    retries: number
  ) => Promise<JournalSqlMaintenanceResult>
): Promise<void> {
  let after: string | null = null
  let pages = 0
  for (;;) {
    const read = await maintain({ kind: 'retention-forgotten', after }, 0)
    if (!isForgottenRead(read)) {
      throw new Error('journal retention forgotten read returned no ids')
    }
    if (read.ids.length === 0) {
      return
    }
    for (const sessionId of read.ids) {
      for (;;) {
        if (++pages > MAX_DISCARD_PAGES) {
          throw new Error('journal retention discard pages exceeded their bound')
        }
        const page = await maintain({ kind: 'chat-discard', sessionId }, RETENTION_LOCK_RETRIES)
        if (!isDiscardPage(page)) {
          throw new Error('journal retention discard page returned no page')
        }
        if (!page.more) {
          break
        }
      }
    }
    after = read.ids.at(-1)!
  }
}
