import { JournalSqlBatchError } from './journal-sql-batch'
import { isTransientSqliteContention } from '../../sqlite/sqlite-read-failure'

/** A lock window within this budget is waited out instead of failing a lifecycle write. */
export const JOURNAL_LOCK_RETRY_ATTEMPTS = 5
export const JOURNAL_LOCK_RETRY_BASE_MS = 50
export const JOURNAL_LOCK_RETRY_MAX_MS = 400
export const JOURNAL_LOCK_RETRY_BUDGET_MS = 1500

export type JournalLockRetryOptions = {
  attempts?: number
  baseMs?: number
  maxMs?: number
  budgetMs?: number
  delay?: (ms: number) => Promise<void>
  random?: () => number
  /** Rewinds state a failed attempt left behind, before the same batch runs again. */
  onRetry?: (error: JournalSqlBatchError) => void
}

/** Only a batch SQLite rolled back, or never began, may retry: a possibly-committed one may not. */
export function isJournalLockBatchFailure(error: unknown): error is JournalSqlBatchError {
  return (
    error instanceof JournalSqlBatchError &&
    error.outcome !== 'indeterminate' &&
    isTransientSqliteContention(error.cause)
  )
}

/**
 * Bounded by attempts and by the sleep budget; each attempt is itself bounded by the connection's
 * busy_timeout, so a contended batch fails for real instead of waiting forever.
 */
export async function runJournalSqlBatchSurvivingLocks<T>(
  run: () => Promise<T>,
  options: JournalLockRetryOptions = {}
): Promise<T> {
  const attempts = options.attempts ?? JOURNAL_LOCK_RETRY_ATTEMPTS
  const baseMs = options.baseMs ?? JOURNAL_LOCK_RETRY_BASE_MS
  const maxMs = options.maxMs ?? JOURNAL_LOCK_RETRY_MAX_MS
  const budgetMs = options.budgetMs ?? JOURNAL_LOCK_RETRY_BUDGET_MS
  const delay =
    options.delay ??
    ((ms: number) => {
      const { promise, resolve } = Promise.withResolvers<void>()
      setTimeout(resolve, ms)
      return promise
    })
  const random = options.random ?? Math.random
  const startedAt = Date.now()
  for (let attempt = 1; ; attempt++) {
    try {
      return await run()
    } catch (error) {
      if (attempt >= attempts || !isJournalLockBatchFailure(error)) {
        throw error
      }
      const remaining = budgetMs - (Date.now() - startedAt)
      if (remaining <= 0) {
        throw error
      }
      options.onRetry?.(error)
      // Exponential backoff with jitter, so writers released together do not retry in lockstep.
      const backoff = Math.min(baseMs * 2 ** (attempt - 1), maxMs)
      await delay(Math.min(backoff * (0.5 + random() / 2), remaining))
    }
  }
}
