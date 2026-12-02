import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import Database from '../../sqlite/sync-database'
import { JournalSqlBatch, JournalSqlBatchError } from './journal-sql-batch'
import {
  isJournalLockBatchFailure,
  runJournalSqlBatchSurvivingLocks
} from './journal-sql-batch-lock-retry'

const directories: string[] = []
const databases: Database.Database[] = []
afterEach(() => {
  for (const db of databases.splice(0)) {
    db.close()
  }
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

type Store = { path: string; db: Database.Database; batch: JournalSqlBatch }

function fileStore(): Store {
  const directory = mkdtempSync(join(tmpdir(), 'journal-sql-batch-lock-retry-'))
  directories.push(directory)
  const path = join(directory, 'journal.db')
  const db = new Database(path)
  databases.push(db)
  // The store's own 5000 would turn each attempt into a 5 s wait; this fixture wants fast attempts.
  db.pragma('busy_timeout = 25')
  db.pragma('journal_mode = WAL')
  db.exec('CREATE TABLE writes (id INTEGER PRIMARY KEY, value TEXT NOT NULL)')
  return { path, db, batch: new JournalSqlBatch(db) }
}

/** A second connection on the same file holding SQLite's write lock, as a contending writer would. */
function lockHolder(path: string): { release: () => void; released: Promise<void> } {
  const holder = new Database(path)
  databases.push(holder)
  holder.exec('BEGIN IMMEDIATE')
  holder.prepare("INSERT INTO writes VALUES (1, 'held')").run()
  const released = Promise.withResolvers<void>()
  return {
    release: () => {
      holder.exec('ROLLBACK')
      released.resolve()
    },
    released: released.promise
  }
}

function writerBatchOf(store: Store) {
  return () =>
    store.batch.run([2], (id) =>
      store.db.prepare('INSERT INTO writes VALUES (?, ?)').run(id, 'batch')
    )
}

it('survives a write lock a second connection releases within the bound', async () => {
  const store = fileStore()
  const { release, released } = lockHolder(store.path)
  // The first attempt fails while the lock is held; the retry's wait ends exactly at the release.
  const result = await runJournalSqlBatchSurvivingLocks(writerBatchOf(store), {
    attempts: 4,
    budgetMs: 5000,
    delay: () => {
      release()
      return released
    },
    random: () => 1
  })
  expect(result.outcomes[0]?.committed).toBe(true)
  // The holder rolled back, so only the batch's row landed.
  expect(store.db.prepare('SELECT value FROM writes').get()).toEqual({ value: 'batch' })
})

it('surfaces the lock error after the bound is exhausted, and the batch still works after', async () => {
  const store = fileStore()
  const { release } = lockHolder(store.path)
  try {
    await expect(
      runJournalSqlBatchSurvivingLocks(writerBatchOf(store), {
        attempts: 3,
        baseMs: 1,
        maxMs: 1,
        budgetMs: 1000,
        delay: () => Promise.resolve()
      })
    ).rejects.toThrow('database is locked')
    // The holder's uncommitted row and every rolled-back attempt are invisible here.
    expect(store.db.prepare('SELECT count(*) AS n FROM writes').get()).toEqual({ n: 0 })
  } finally {
    release()
  }
  const result = await store.batch.run([3], (id) =>
    store.db.prepare('INSERT INTO writes VALUES (?, ?)').run(id, 'after')
  )
  expect(result.outcomes[0]?.committed).toBe(true)
  expect(store.db.prepare('SELECT value FROM writes').get()).toEqual({ value: 'after' })
})

it('does not wait out a failure that is not a lock', async () => {
  const delay = vi.fn(() => Promise.resolve())
  const failure = new JournalSqlBatchError('rolled-back', new Error('disk I/O error'))
  await expect(
    runJournalSqlBatchSurvivingLocks(() => Promise.reject(failure), { attempts: 4, delay })
  ).rejects.toBe(failure)
  expect(delay).not.toHaveBeenCalled()
})

it('never retries an indeterminate batch: it may have committed', async () => {
  const delay = vi.fn(() => Promise.resolve())
  const failure = new JournalSqlBatchError('indeterminate', new Error('database is locked'))
  await expect(
    runJournalSqlBatchSurvivingLocks(() => Promise.reject(failure), { attempts: 4, delay })
  ).rejects.toBe(failure)
  expect(delay).not.toHaveBeenCalled()
  expect(isJournalLockBatchFailure(failure)).toBe(false)
})
