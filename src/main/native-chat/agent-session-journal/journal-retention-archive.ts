// The archive half of retention, on the journal SQL worker: a consistent copy of the live
// database, its integrity proof, and its digest. Read-only connections only.

import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import Database from '../../sqlite/sync-database'
import { JOURNAL_RETENTION_SESSION_TABLE } from './journal-retention-state'

/** A consistent copy of the live WAL database through the SQLite backup API, never a file copy. */
export async function archiveJournalDatabase(source: string, destination: string): Promise<void> {
  const db = new Database(source, { readonly: true, timeout: 5000 })
  try {
    await db.backup(destination)
  } finally {
    db.close()
  }
}

/** The archive must open, pass integrity_check, and count the sessions it will be judged by. */
export async function verifyJournalArchive(file: string): Promise<number> {
  const db = new Database(file, { readonly: true, fileMustExist: true })
  try {
    const integrity = String(
      db.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'failed'
    )
    if (integrity !== 'ok') {
      throw new Error(`journal archive integrity check failed: ${integrity}`)
    }
    return Number(
      db.prepare(`SELECT COUNT(*) AS count FROM ${JOURNAL_RETENTION_SESSION_TABLE}`).get()?.count
    )
  } finally {
    db.close()
  }
}

export async function digestJournalArchive(
  file: string
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256')
  const stream = createReadStream(file)
  for await (const chunk of stream) {
    hash.update(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk)
  }
  return { bytes: statSync(file).size, sha256: hash.digest('hex') }
}
