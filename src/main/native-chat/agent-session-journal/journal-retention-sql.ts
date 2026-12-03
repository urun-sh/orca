// The writer worker's retention operations, including the archive and finish steps that run
// on their own drain outside the writer batch: VACUUM, TRUNCATE checkpoints and the backup
// API need the connection (or a read-only one) rather than the batch's transaction.

import { statSync } from 'node:fs'
import { mkdtemp, readdir, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import type Database from '../../sqlite/sync-database'
import { runJournalTransaction } from './database/journal-database'
import { readForgottenJournalChats } from './journal-forgotten-chats'
import { journalSqlFailure } from './journal-sql-failure'
import {
  archiveJournalDatabase,
  digestJournalArchive,
  verifyJournalArchive
} from './journal-retention-archive'
import {
  isFinishOperation,
  JOURNAL_RETENTION_STATE_KEY,
  parseJournalRetentionState,
  type JournalRetentionArchiveResult,
  type JournalRetentionFinishOperation,
  type JournalRetentionFinishResult,
  type JournalRetentionState
} from './journal-retention-state'
import type { JournalSqlRequest, JournalSqlResponse } from './journal-sql-protocol'

export function readJournalRetentionState(db: Database.Database): JournalRetentionState {
  const row = db
    .prepare('SELECT value FROM agent_session_store_meta WHERE key=?')
    .get(JOURNAL_RETENTION_STATE_KEY)
    ?.value?.toString()
  return row ? parseJournalRetentionState(row) : emptyState()
}

function emptyState(): JournalRetentionState {
  return { lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastRun: null }
}

function writeJournalRetentionState(db: Database.Database, state: JournalRetentionState): void {
  db.prepare('INSERT OR REPLACE INTO agent_session_store_meta (key, value) VALUES (?, ?)').run(
    JOURNAL_RETENTION_STATE_KEY,
    JSON.stringify(state)
  )
}

export function recordJournalRetentionAttempt(db: Database.Database, now: number): void {
  writeJournalRetentionState(db, { ...readJournalRetentionState(db), lastAttemptAt: now })
}

export function recordJournalRetentionFailure(db: Database.Database, message: string): void {
  writeJournalRetentionState(db, {
    ...readJournalRetentionState(db),
    lastError: message.slice(0, 2000)
  })
}

/** Forgotten chats whose rows are still to delete, after `after` in id order. */
export function readJournalRetentionForgotten(
  db: Database.Database,
  after: string | null
): readonly string[] {
  return readForgottenJournalChats(db, after)
}

const CHECKPOINT_ATTEMPTS = 5
const CHECKPOINT_RETRY_MS = 250

/** TRUNCATE needs readers out of the WAL; short pinning windows are survived, not surfaced. */
async function truncateCheckpoint(db: Database.Database): Promise<{ busy: boolean }> {
  const stored = Number(db.pragma('busy_timeout', { simple: true }) ?? 5000)
  db.pragma('busy_timeout = 0')
  try {
    for (let attempt = 0; attempt < CHECKPOINT_ATTEMPTS; attempt++) {
      const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
      if (row && Number(row.busy) === 0 && Number(row.checkpointed) === Number(row.log)) {
        return { busy: false }
      }
      if (attempt + 1 < CHECKPOINT_ATTEMPTS) {
        await new Promise((resolve) => setTimeout(resolve, CHECKPOINT_RETRY_MS))
      }
    }
    return { busy: true }
  } finally {
    db.pragma(`busy_timeout = ${stored}`)
  }
}

/** The consistent archive plus the run's opening facts, before anything is deleted. */
export async function runJournalRetentionArchive(
  stateDirectory: string,
  filename: string
): Promise<JournalRetentionArchiveResult> {
  await removeAbandonedRetentionArchives(stateDirectory)
  const tempDir = await mkdtemp(join(stateDirectory, `.journal-retention-archive-${process.pid}-`))
  const archiveFile = join(tempDir, 'archive.db')
  await archiveJournalDatabase(filename, archiveFile)
  const sessionCount = await verifyJournalArchive(archiveFile)
  const { bytes, sha256 } = await digestJournalArchive(archiveFile)
  return {
    kind: 'retention-archive',
    tempDir,
    archiveFile,
    archiveBytes: bytes,
    archiveSha256: sha256,
    sessionCount,
    bytesBefore: statSync(filename).size
  }
}

/** A crashed run's temp archive is a dead pid's directory: only recognized dead ones are ours. */
async function removeAbandonedRetentionArchives(stateDirectory: string): Promise<void> {
  let names: string[]
  try {
    names = (await readdir(stateDirectory)).filter((name) =>
      /^\.journal-retention-archive-[1-9][0-9]*-/.test(name)
    )
  } catch {
    return
  }
  for (const name of names) {
    const match = /^\.journal-retention-archive-([1-9][0-9]*)-/.exec(name)
    if (!match || !abandonedOwner(Number(match[1]))) {
      continue
    }
    await rm(join(stateDirectory, name), { recursive: true, force: true }).catch(() => undefined)
  }
}

function abandonedOwner(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid > 2147483647) {
    return false
  }
  try {
    process.kill(pid, 0)
  } catch (error) {
    return error instanceof Error && 'code' in error && error.code === 'ESRCH'
  }
  return false
}

/** Checkpoint, VACUUM, checkpoint, then persist the run outcome on the writer's own connection. */
export async function runJournalRetentionFinish(
  db: Database.Database,
  filename: string,
  operation: JournalRetentionFinishOperation
): Promise<JournalRetentionFinishResult> {
  if (db.isTransaction) {
    throw new Error('journal retention finish requires the connection outside a transaction')
  }
  await truncateCheckpoint(db)
  db.exec('VACUUM')
  const checkpoint = await truncateCheckpoint(db)
  const bytesAfter = (await stat(filename)).size
  const finishedAt = Date.now()
  const state: JournalRetentionState = {
    ...readJournalRetentionState(db),
    lastSuccessAt: finishedAt,
    lastError: null,
    lastRun: {
      startedAt: operation.startedAt,
      finishedAt,
      archiveKey: operation.archiveKey,
      archiveSha256: operation.archiveSha256,
      archiveBytes: operation.archiveBytes,
      sessionCount: operation.sessionCount,
      sessionsDeleted: operation.sessionsDeleted,
      bytesBefore: operation.bytesBefore,
      bytesAfter
    }
  }
  runJournalTransaction(db, () => writeJournalRetentionState(db, state))
  return { kind: 'retention-finish', bytesAfter, checkpointBusy: checkpoint.busy, state }
}

/** The retention steps ride the maintenance protocol but must never enter the writer batch. */
export function journalRetentionStepRequest(request: JournalSqlRequest): boolean {
  return (
    request.command.type === 'maintenance' &&
    (request.command.operation.kind === 'retention-finish' ||
      request.command.operation.kind === 'retention-archive')
  )
}

/** Replies the archive and finish steps on their own drain, outside the writer batch: one drain
 *  runs one step alone, so no write transaction is open beside VACUUM or the backup. */
export async function replyJournalRetentionStep(
  pending: readonly JournalSqlRequest[],
  reply: (response: JournalSqlResponse) => void,
  stateDirectory: string,
  filename: string,
  database: Database.Database | undefined,
  writable: boolean
): Promise<void> {
  const request = pending.find(journalRetentionStepRequest)
  if (!request || request.command.type !== 'maintenance') {
    return
  }
  const { operation } = request.command
  try {
    if (!database || !writable) {
      throw new Error('journal retention steps require a writable journal')
    }
    if (!isFinishOperation(operation)) {
      reply({
        type: 'maintenance',
        id: request.id,
        result: await runJournalRetentionArchive(stateDirectory, filename)
      })
      return
    }
    reply({
      type: 'maintenance',
      id: request.id,
      result: await runJournalRetentionFinish(database, filename, operation)
    })
  } catch (error) {
    reply({
      type: 'failed',
      id: request.id,
      outcome: 'not-dispatched',
      error: journalSqlFailure(error)
    })
  }
}
