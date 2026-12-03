// The retention run's persisted state and protocol shapes: the writer worker executes the
// steps, the main-process scheduler sequences them, and both share these pure definitions.

export const JOURNAL_RETENTION_STATE_KEY = 'journal.retention.state'
/** The manifest names the table its session_count counts, exactly as the restore tool reads it. */
export const JOURNAL_RETENTION_SESSION_TABLE = 'agent_session_records'

export type JournalRetentionRecordedRun = {
  startedAt: number
  finishedAt: number
  archiveKey: string
  archiveSha256: string
  archiveBytes: number
  sessionCount: number
  sessionsDeleted: number
  bytesBefore: number
  bytesAfter: number
}

export type JournalRetentionState = {
  lastAttemptAt: number | null
  lastSuccessAt: number | null
  lastError: string | null
  lastRun: JournalRetentionRecordedRun | null
}

export type JournalRetentionFinishOperation = {
  startedAt: number
  archiveKey: string
  archiveSha256: string
  archiveBytes: number
  sessionCount: number
  sessionsDeleted: number
  bytesBefore: number
}

export type JournalRetentionFinishResult = {
  kind: 'retention-finish'
  bytesAfter: number
  checkpointBusy: boolean
  state: JournalRetentionState
}

export type JournalRetentionArchiveResult = {
  kind: 'retention-archive'
  /** The worker's temp directory; the scheduler removes it once the upload is verified. */
  tempDir: string
  archiveFile: string
  archiveBytes: number
  archiveSha256: string
  sessionCount: number
  /** The live database's size before anything was deleted. */
  bytesBefore: number
}

export const isRetentionRead = (
  result: unknown
): result is { kind: 'retention-state'; state: JournalRetentionState } =>
  isShape(result) && result.kind === 'retention-state' && isShape(result.state)

export const isForgottenRead = (
  result: unknown
): result is { kind: 'retention-forgotten'; ids: readonly string[] } =>
  isShape(result) && result.kind === 'retention-forgotten' && Array.isArray(result.ids)

export const isDiscardPage = (result: unknown): result is { kind: 'chat-discard'; more: boolean } =>
  isShape(result) && result.kind === 'chat-discard' && typeof result.more === 'boolean'

export const isFinishResult = (result: unknown): result is JournalRetentionFinishResult =>
  isShape(result) && result.kind === 'retention-finish' && typeof result.bytesAfter === 'number'

export const isArchiveResult = (result: unknown): result is JournalRetentionArchiveResult =>
  isShape(result) &&
  result.kind === 'retention-archive' &&
  typeof result.tempDir === 'string' &&
  typeof result.archiveFile === 'string'

/** The finish step carries the run's facts; the step router sends everything else to the archive. */
export const isFinishOperation = (
  operation: unknown
): operation is JournalRetentionFinishOperation =>
  isShape(operation) && operation.kind === 'retention-finish'

function isShape(result: unknown): result is Record<string, unknown> {
  return typeof result === 'object' && result !== null
}

/** The persisted state from its store-meta JSON, or an unreadable marker the next run overwrites. */
export function parseJournalRetentionState(row: string): JournalRetentionState {
  try {
    const parsed: unknown = JSON.parse(row)
    if (!isShape(parsed)) {
      throw new Error('journal retention state is not an object')
    }
    return {
      lastAttemptAt: finiteNumber(parsed.lastAttemptAt),
      lastSuccessAt: finiteNumber(parsed.lastSuccessAt),
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      lastRun: isRecordedRun(parsed.lastRun) ? parsed.lastRun : null
    }
  } catch {
    return {
      lastAttemptAt: null,
      lastSuccessAt: null,
      lastError: 'unreadable state',
      lastRun: null
    }
  }
}

function finiteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function isRecordedRun(value: unknown): value is JournalRetentionRecordedRun {
  return (
    isShape(value) &&
    typeof value.startedAt === 'number' &&
    typeof value.finishedAt === 'number' &&
    typeof value.archiveKey === 'string' &&
    typeof value.archiveSha256 === 'string' &&
    typeof value.archiveBytes === 'number' &&
    typeof value.sessionCount === 'number' &&
    typeof value.sessionsDeleted === 'number' &&
    typeof value.bytesBefore === 'number' &&
    typeof value.bytesAfter === 'number'
  )
}

/** The archive object's timestamp: agent-session-domain-<YYYYMMDDTHHMMSSZ>.db. */
export function stampJournalArchive(now: number): string {
  return new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
}
