// Weekly retention of the chat journal: archive to R2, verify, then delete, checkpoint and
// VACUUM, all in one run. The app owns the schedule: one interval timer plus the persisted
// last-run state, so a restart neither loses nor repeats a run inside the cadence.

import { rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { JournalSqlDatabase } from './database/journal-sql-database'
import type { JournalSqlMaintenance, JournalSqlMaintenanceResult } from './journal-sql-maintenance'
import type { StructuredAgentSessionLogger } from '../agent-session-wire/host/structured-agent-session-logger'
import type { AgentSessionRecord } from '../../../shared/agent-session/lifecycle/agent-session-record'
import { agentSessionLeaseIsReleased } from '../../../shared/agent-session/lifecycle/leases/agent-session-lease-adjudication'
import { agentSessionRecordLastUsedAt } from '../../runtime/agent-session/records/agent-session-record-forget'
import {
  isArchiveResult,
  isDiscardPage,
  isFinishResult,
  isForgottenRead,
  isRetentionRead,
  JOURNAL_RETENTION_SESSION_TABLE,
  stampJournalArchive
} from './journal-retention-state'
import type { JournalRetentionUploader } from './journal-retention-r2'

const WEEK_MS = 7 * 24 * 60 * 60 * 1000
const RETRY_MS = 24 * 60 * 60 * 1000
const TICK_MS = 30 * 60 * 1000
const FIRST_TICK_MS = 10 * 60 * 1000
const RETENTION_AGE_MS = 7 * 24 * 60 * 60 * 1000
const LOCK_RETRIES = 5
const LOCK_RETRY_MAX_MS = 800
/** Chat-discard pages are bounded; this only bounds a pathological loop that never drains. */
const MAX_DISCARD_PAGES = 200_000
/** Marker file (in the state directory): touching it forces the next tick to run once. */
const FORCE_MARKER = 'journal-retention-force'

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

export type JournalRetentionDeps = {
  journalDatabase: Pick<JournalSqlDatabase, 'readOnly' | 'isClosed' | 'stateDirectory'>
  /** Each operation runs alone on the writer, through the journal's own serialization seam. */
  maintain: (operation: JournalSqlMaintenance) => Promise<JournalSqlMaintenanceResult>
  stateDirectory: string
  host: JournalRetentionHost
  logger: StructuredAgentSessionLogger
  uploader: JournalRetentionUploader | null
  intervalMs?: number
  now?: () => number
}

export type JournalRetentionRun = {
  archiveKey: string
  archiveSha256: string
  sessionCount: number
  sessionsDeleted: number
  bytesBefore: number
  bytesAfter: number
}

/** Starts the weekly timer; returns its stop. Disabled without R2 config or on a read-only store. */
export function scheduleJournalRetention(deps: JournalRetentionDeps): () => void {
  if (!deps.uploader) {
    deps.logger.warn('chat journal retention is disabled: no R2 archive credentials', {
      scope: 'journal-retention'
    })
    return () => undefined
  }
  if (deps.journalDatabase.readOnly) {
    return () => undefined
  }
  const retention = new JournalRetention(deps)
  retention.start()
  return () => retention.stop()
}

export class JournalRetention {
  private timer: ReturnType<typeof setInterval> | null = null
  private first: ReturnType<typeof setTimeout> | null = null
  private running = false
  private stopped = false

  constructor(private readonly deps: JournalRetentionDeps) {}

  start(): void {
    this.first = setTimeout(() => void this.tick(), FIRST_TICK_MS)
    this.first.unref?.()
    this.timer = setInterval(() => void this.tick(), this.deps.intervalMs ?? TICK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.first) {
      clearTimeout(this.first)
      this.first = null
    }
  }

  /** One run at a time; a failing run logs one line, alerts, and leaves the rows alone. */
  async tick(): Promise<JournalRetentionRun | null> {
    if (this.running || this.stopped || this.deps.journalDatabase.isClosed) {
      return null
    }
    this.running = true
    try {
      return await this.runWhenDue()
    } catch (error) {
      this.report(error)
      return null
    } finally {
      this.running = false
    }
  }

  private report(error: unknown): void {
    this.deps.logger.error('chat journal retention failed; nothing was deleted', {
      scope: 'journal-retention',
      error
    })
    void this.maintain(
      { kind: 'retention-failed', message: error instanceof Error ? error.message : String(error) },
      0
    ).catch(() => undefined)
  }

  private async runWhenDue(): Promise<JournalRetentionRun | null> {
    const now = this.deps.now?.() ?? Date.now()
    const state = await this.maintain({ kind: 'retention-state' }, 0)
    if (!isRetentionRead(state)) {
      throw new Error('journal retention state read returned no state')
    }
    const forceMarker = join(this.deps.stateDirectory, FORCE_MARKER)
    const forced = await stat(forceMarker).then(
      () => true,
      () => false
    )
    if (forced) {
      await rm(forceMarker, { force: true })
    }
    if (!isRetentionDue(state.state, now) && !forced) {
      return null
    }
    // One attempt marker before anything else: a failed run retries a day later, not every tick.
    await this.maintain({ kind: 'retention-attempt', now }, 0)
    return await this.run(now)
  }

  private async run(now: number): Promise<JournalRetentionRun> {
    const archive = await this.maintain({ kind: 'retention-archive' }, 0)
    if (!isArchiveResult(archive)) {
      throw new Error('journal retention archive step returned no archive')
    }
    try {
      const key = `journal-archives/agent-session-domain-${stampJournalArchive(now)}.db`
      const uploader = this.deps.uploader
      if (!uploader) {
        throw new Error('journal retention runs without an uploader')
      }
      await uploader.putObject(key, archive.archiveFile, archive.archiveBytes)
      await uploader.verifyObject(key, archive.archiveFile, archive.archiveBytes)
      const manifest = JSON.stringify({
        archive: key,
        sha256: archive.archiveSha256,
        bytes: archive.archiveBytes,
        session_table: JOURNAL_RETENTION_SESSION_TABLE,
        session_count: archive.sessionCount,
        created_at: new Date(now).toISOString()
      })
      await uploader.putObjectBytes(`${key}.json`, manifest)
      await uploader.verifyObjectBytes(`${key}.json`, manifest)
      // Only a verified upload may delete: everything below refuses to run without one.
      const sessionsDeleted = await this.forgetCandidates(now - RETENTION_AGE_MS)
      await this.drainForgottenPages()
      const finished = await this.maintain(
        {
          kind: 'retention-finish',
          startedAt: now,
          archiveKey: key,
          archiveSha256: archive.archiveSha256,
          archiveBytes: archive.archiveBytes,
          sessionCount: archive.sessionCount,
          sessionsDeleted,
          bytesBefore: archive.bytesBefore
        },
        LOCK_RETRIES
      )
      if (!isFinishResult(finished)) {
        throw new Error('journal retention finish returned no outcome')
      }
      this.deps.logger.warn(
        `chat journal retention ran: archive ${key} sha256 ${archive.archiveSha256}, deleted ${sessionsDeleted} sessions, ${archive.bytesBefore} -> ${finished.bytesAfter} bytes`,
        { scope: 'journal-retention' }
      )
      return {
        archiveKey: key,
        archiveSha256: archive.archiveSha256,
        sessionCount: archive.sessionCount,
        sessionsDeleted,
        bytesBefore: archive.bytesBefore,
        bytesAfter: finished.bytesAfter
      }
    } finally {
      // The archive is on R2 or the run failed; the worker's temp copy is dead weight either way.
      await rm(archive.tempDir, { recursive: true, force: true }).catch(() => undefined)
    }
  }

  /** Through the record store, so the in-memory record state and tabs forget with the rows. */
  private async forgetCandidates(cutoff: number): Promise<number> {
    const stale = this.deps.host.deps.store
      .listRecords()
      .filter(
        (record) =>
          agentSessionRecordLastUsedAt(record) < cutoff &&
          agentSessionLeaseIsReleased(record.lease) &&
          record.lastTurn?.state !== 'open'
      )
    let deleted = 0
    for (const record of stale) {
      const forgotten = await this.deps.host.serialize(record.sessionId, async () => {
        if (
          this.deps.host.hasSession(record.sessionId) ||
          this.deps.host.deps.hasOpenDispatch?.(record)
        ) {
          return false
        }
        const tabShown = this.deps.host.isSessionTabVisible(record.sessionId)
        const forgot = await this.deps.host.deps.store.forgetIdleChat(
          { sessionId: record.sessionId, location: record.location, idleBefore: cutoff },
          async () => agentSessionRecordLastUsedAt(record) < cutoff
        )
        if (forgot && tabShown) {
          await this.deps.host.setSessionTabVisibility(record.sessionId, false)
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
  private async drainForgottenPages(): Promise<void> {
    let after: string | null = null
    let pages = 0
    for (;;) {
      const read = await this.maintain({ kind: 'retention-forgotten', after }, 0)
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
          const page = await this.maintain({ kind: 'chat-discard', sessionId }, LOCK_RETRIES)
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

  /** Short writer-lock windows are survived with jitter, never surfaced as a failed run. */
  private async maintain(
    operation: JournalSqlMaintenance,
    retries: number
  ): Promise<JournalSqlMaintenanceResult> {
    let attempt = 0
    for (;;) {
      try {
        return await this.deps.maintain(operation)
      } catch (error) {
        if (attempt >= retries || !isJournalLockError(error)) {
          throw error
        }
        attempt += 1
        await waitMs(Math.random() * LOCK_RETRY_MAX_MS)
      }
    }
  }
}

function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isJournalLockError(error: unknown): boolean {
  const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error)
  return /database is locked|database is busy|SQLITE_BUSY/i.test(message)
}

function isRetentionDue(state: JournalRetentionStateLike, now: number): boolean {
  if (state.lastAttemptAt === null) {
    return true
  }
  const succeeded = state.lastSuccessAt !== null && state.lastSuccessAt >= state.lastAttemptAt
  return now >= state.lastAttemptAt + (succeeded ? WEEK_MS : RETRY_MS)
}

type JournalRetentionStateLike = {
  lastAttemptAt: number | null
  lastSuccessAt: number | null
}
