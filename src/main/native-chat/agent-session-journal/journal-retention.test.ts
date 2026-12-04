// @orca-isolated-worker -- Suite hooks own the temporary SQL worker bundle.
import { afterEach, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from '../../sqlite/sync-database'
import type { JournalSqlDatabase } from './database/journal-sql-database'
import {
  closeTestAgentSessionDatabase,
  openTestAgentSessionDatabase,
  openTestAgentSessionRecordStore
} from '../../runtime/agent-session/records/agent-session-record-store-test-harness'
import { withTestAgentSessionDatabase } from '../../runtime/agent-session/records/agent-session-record-store-persistence.test-fixture'
import { agentSessionRecordFixture } from '../testing/agent-session-record-test-fixture'
import { encodeAgentSessionRecord } from '../../../shared/agent-session/lifecycle/records/agent-session-record-stored-form'
import { journalDomainDatabasePath } from './database/journal-host-database'
import { journalRetentionR2Config } from './journal-retention-r2'
import {
  journalRetentionOnStart,
  JournalRetention,
  type JournalRetentionDeps
} from './journal-retention'
import { isRetentionRead, type JournalRetentionState } from './journal-retention-state'

const DAY = 24 * 60 * 60 * 1000
const NOW = Date.UTC(2026, 11, 3, 12, 0, 0)
/** Real-shaped session ids: the stored-form decoder refuses anything else. */
const sessionId = (n: number): string => `00000000-0000-4000-8000-00000000000${n}`
const LOCATION = {
  executionHostId: 'local',
  wslDistro: null,
  workspaceId: 'repo::/workspaces/repo/main',
  workspaceKind: 'git-worktree'
} as const

const directories: string[] = []
afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
  vi.restoreAllMocks()
})

function freshDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'orca-journal-retention-'))
  directories.push(directory)
  return directory
}

function staleRecord(sessionId: string, createdAt: number) {
  return agentSessionRecordFixture({ sessionId, createdAt, location: LOCATION })
}

/** N old chats (30 days idle) with heavy saved rows, plus one fresh chat with a little history. */
async function seed(directory: string, oldSessions: readonly string[], itemsPerOldSession: number) {
  await withTestAgentSessionDatabase(directory, (db) => {
    const insert = db.prepare(
      'INSERT INTO agent_session_records(session_id,record_json) VALUES(?,?)'
    )
    const tab = db.prepare('INSERT INTO agent_session_tabs VALUES(?,?,?)')
    const state =
      db.prepare(`INSERT INTO journal_chat_state(session_id,workspace_id,epoch,last_activity_at)
      VALUES(?,?,'current',?)`)
    const item = db.prepare(`INSERT INTO journal_items(session_id,epoch,item_id,ordinal,revision,
      sequence,sequence_index,owner_fence,payload_json) VALUES(?,?,'current',?,1,?,?,1,?)`)
    const payload = 'x'.repeat(1024)
    insert.run(
      sessionId(4),
      JSON.stringify(encodeAgentSessionRecord(staleRecord(sessionId(4), NOW - DAY)))
    )
    tab.run('tab-fresh', sessionId(4), 0)
    state.run(sessionId(4), LOCATION.workspaceId, NOW - DAY)
    item.run(sessionId(4), 'fresh-item-0', 0, 1, 0, payload)
    oldSessions.forEach((sessionId, index) => {
      insert.run(
        sessionId,
        JSON.stringify(encodeAgentSessionRecord(staleRecord(sessionId, NOW - 30 * DAY)))
      )
      tab.run(`tab-${sessionId}`, sessionId, index + 1)
      state.run(sessionId, LOCATION.workspaceId, NOW - 30 * DAY)
      for (let ordinal = 0; ordinal < itemsPerOldSession; ordinal++) {
        item.run(sessionId, `${sessionId}-item-${ordinal}`, ordinal, ordinal + 1, ordinal, payload)
      }
    })
  })
}

type Upload = { key: string; bytes?: number; body?: string; archiveSessionCount?: number }

function stubUploader(failure?: Error) {
  const uploads: Upload[] = []
  return {
    uploads,
    putObject: async (key: string, file: string, bytes: number) => {
      if (failure) {
        throw failure
      }
      const db = new Database(file, { readonly: true, fileMustExist: true })
      try {
        uploads.push({
          key,
          bytes,
          archiveSessionCount: Number(
            db.prepare('SELECT COUNT(*) AS count FROM agent_session_records').get()?.count
          )
        })
      } finally {
        db.close()
      }
    },
    putObjectBytes: async (key: string, body: string) => {
      if (failure) {
        throw failure
      }
      uploads.push({ key, body })
    },
    verifyObject: async () => undefined,
    verifyObjectBytes: async () => undefined
  }
}

function retentionDeps(
  directory: string,
  uploader: ReturnType<typeof stubUploader> | null,
  now: () => number
): Pick<JournalRetentionDeps, 'stateDirectory' | 'logger' | 'uploader' | 'now' | 'onStart'> {
  return {
    stateDirectory: directory,
    logger: {
      warn: vi.fn(),
      error: vi.fn()
    },
    uploader,
    now
  }
}

async function openRetentionFixture(
  directory: string,
  deps: Pick<JournalRetentionDeps, 'stateDirectory' | 'logger' | 'uploader' | 'now' | 'onStart'>
) {
  const journalDatabase = await openTestAgentSessionDatabase(directory)
  const store = await openTestAgentSessionRecordStore(directory)
  const retention = new JournalRetention({
    ...deps,
    journalDatabase,
    maintain: (operation) =>
      journalDatabase.serialize('journal-retention', (writer) => writer.maintain(operation)),
    host: {
      serialize: async (_sessionId, task) => task(),
      hasSession: () => false,
      isSessionTabVisible: () => false,
      setSessionTabVisibility: () => undefined,
      deps: {
        store: { listRecords: () => store.listRecords(), forgetIdleChat: store.forgetIdleChat }
      }
    }
  })
  return { journalDatabase, retention }
}

async function recordIds(directory: string): Promise<string[]> {
  return await withTestAgentSessionDatabase(directory, (db) =>
    db
      .prepare('SELECT session_id AS id FROM agent_session_records ORDER BY session_id')
      .all()
      .map((row) => String(row.id))
  )
}

it('uploads a verified archive, deletes only stale sessions, checkpoints and shrinks the file', async () => {
  const directory = freshDirectory()
  const old = [sessionId(1), sessionId(2), sessionId(3)]
  await seed(directory, old, 700)
  const before = statSync(journalDomainDatabasePath(directory)).size
  expect(before).toBeGreaterThan(1024 * 1024)
  const uploader = stubUploader()
  const deps = retentionDeps(directory, uploader, () => NOW)
  const { retention } = await openRetentionFixture(directory, deps)
  const run = await retention.tick()
  expect(run).not.toBeNull()
  const runResult = run!
  expect(runResult.sessionsDeleted).toBe(3)
  expect(await recordIds(directory)).toEqual([sessionId(4)])

  const archive = uploader.uploads.find((upload) => upload.key.endsWith('.db'))!
  const manifest = JSON.parse(
    uploader.uploads.find((upload) => upload.key === `${archive.key}.json`)!.body!
  )
  expect(archive.archiveSessionCount).toBe(4)
  expect(manifest).toMatchObject({
    archive: archive.key,
    bytes: archive.bytes,
    session_table: 'agent_session_records',
    session_count: 4
  })
  expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/)
  expect(runResult.archiveSha256).toBe(manifest.sha256)
  expect(runResult.sessionCount).toBe(4)
  expect(runResult.bytesBefore).toBe(before)
  // The freed pages are handed back in the same run.
  expect(runResult.bytesAfter).toBeLessThan(before / 2)
  // The status line is the live-run proof: archive, verified sha, deletions, sizes.
  const status = vi.mocked(deps.logger.warn).mock.calls.at(-1)?.[0]
  expect(status).toContain(archive.key)
  expect(status).toContain(manifest.sha256)
  expect(status).toContain(String(before))
})

it('refuses to delete when the upload fails, and alerts', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1), sessionId(2)], 10)
  const uploader = stubUploader(new Error('r2 upload unavailable'))
  const deps = retentionDeps(directory, uploader, () => NOW)
  const { retention } = await openRetentionFixture(directory, deps)
  expect(await retention.tick()).toBeNull()
  expect(await recordIds(directory)).toEqual([sessionId(1), sessionId(2), sessionId(4)])
  expect(deps.logger.error).toHaveBeenCalledTimes(1)
  const fields = vi.mocked(deps.logger.error).mock.calls[0]?.[1]
  expect(fields?.scope).toBe('journal-retention')
})

it('persists the last run, so a restart does not run again inside the week', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  let now = NOW
  const uploader = stubUploader()
  const first = await openRetentionFixture(
    directory,
    retentionDeps(directory, uploader, () => now)
  )
  expect((await first.retention.tick())?.sessionsDeleted).toBe(1)
  await closeTestAgentSessionDatabase(directory)

  // A restarted process reads the persisted last-run state from the database.
  const uploaderRestart = stubUploader()
  const restarted = await openRetentionFixture(
    directory,
    retentionDeps(directory, uploaderRestart, () => now)
  )
  expect(await restarted.retention.tick()).toBeNull()
  expect(uploaderRestart.uploads).toEqual([])

  now += 8 * DAY
  expect(await restarted.retention.tick()).not.toBeNull()
  expect(uploaderRestart.uploads.some((upload) => upload.key.endsWith('.db'))).toBe(true)
  await closeTestAgentSessionDatabase(directory)
})

it('reads endpoint, bucket and credentials only from the environment', () => {
  expect(
    journalRetentionR2Config({
      ORCA_R2_ENDPOINT: 'https://example.r2.cloudflarestorage.com',
      ORCA_R2_ACCESS_KEY_ID: ' key ',
      ORCA_R2_SECRET_ACCESS_KEY: 'secret'
    })
  ).toEqual({
    endpoint: 'https://example.r2.cloudflarestorage.com',
    bucket: 'urun-orca-state',
    accessKeyId: 'key',
    secretAccessKey: 'secret'
  })
  expect(journalRetentionR2Config({ ORCA_R2_ENDPOINT: 'https://example.r2' })).toBeNull()
})

const HOUR = 60 * 60 * 1000

async function readState(
  journalDatabase: Pick<JournalSqlDatabase, 'serialize'>
): Promise<JournalRetentionState> {
  const read = await journalDatabase.serialize('journal-retention', (writer) =>
    writer.maintain({ kind: 'retention-state' })
  )
  if (!isRetentionRead(read)) {
    throw new Error('journal retention state read returned no state')
  }
  return read.state
}

/**
 * Starts under fake clocks and advances until `done` or a full 10 s window has passed; the
 * run's promises flush between steps, so no wall-clock wait is involved.
 */
async function startAndAdvance(
  retention: JournalRetention,
  done: () => boolean | Promise<boolean>
): Promise<void> {
  vi.useFakeTimers()
  retention.start()
  for (let step = 0; step < 100; step++) {
    if (await done()) {
      break
    }
    await vi.advanceTimersByTimeAsync(100)
  }
  vi.useRealTimers()
}

it('with the flag off, startup schedules no run even without persisted state', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  const uploader = stubUploader()
  const { journalDatabase, retention } = await openRetentionFixture(
    directory,
    retentionDeps(directory, uploader, () => NOW)
  )
  await startAndAdvance(retention, () => false)
  retention.stop()
  expect(uploader.uploads).toEqual([])
  expect((await readState(journalDatabase)).lastAttemptAt).toBeNull()
  await closeTestAgentSessionDatabase(directory)
})

it('with the flag on and no state, startup runs once and persists the outcome', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  const uploader = stubUploader()
  const deps = { ...retentionDeps(directory, uploader, () => NOW), onStart: true }
  const { journalDatabase, retention } = await openRetentionFixture(directory, deps)
  await startAndAdvance(retention, async () => (await readState(journalDatabase)).lastRun !== null)
  retention.stop()
  expect(uploader.uploads.filter((upload) => upload.key.endsWith('.db'))).toHaveLength(1)
  expect((await readState(journalDatabase)).lastAttemptAt).toBe(NOW)
  // The persisted outcome is the guard: a second startup inside 24 h must not repeat.
  expect(await retention.startupTick()).toBeNull()
  expect(uploader.uploads.filter((upload) => upload.key.endsWith('.db'))).toHaveLength(1)
  await closeTestAgentSessionDatabase(directory)
})

it('with the flag on and the last run 1 h old, startup skips with one line', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  const first = await openRetentionFixture(directory, {
    ...retentionDeps(directory, stubUploader(), () => NOW),
    onStart: true
  })
  await startAndAdvance(
    first.retention,
    async () => (await readState(first.journalDatabase)).lastRun !== null
  )
  first.retention.stop()
  await closeTestAgentSessionDatabase(directory)

  const restartedUploader = stubUploader()
  const restartedDeps = {
    ...retentionDeps(directory, restartedUploader, () => NOW + HOUR),
    onStart: true
  }
  const restarted = await openRetentionFixture(directory, restartedDeps)
  expect(await restarted.retention.startupTick()).toBeNull()
  expect(restartedUploader.uploads).toEqual([])
  const warnings = vi.mocked(restartedDeps.logger.warn).mock.calls
  expect(warnings).toHaveLength(1)
  expect(warnings[0]?.[0] ?? '').toContain('skipped')
  expect(warnings[0]?.[0] ?? '').toContain('1h')
  expect(warnings[0]?.[1]?.scope).toBe('journal-retention')
  await closeTestAgentSessionDatabase(directory)
})

it('with the flag on and the last run 25 h old, startup runs exactly once', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  const first = await openRetentionFixture(directory, {
    ...retentionDeps(directory, stubUploader(), () => NOW),
    onStart: true
  })
  await startAndAdvance(
    first.retention,
    async () => (await readState(first.journalDatabase)).lastRun !== null
  )
  first.retention.stop()
  await closeTestAgentSessionDatabase(directory)

  const restartedUploader = stubUploader()
  const restarted = await openRetentionFixture(directory, {
    ...retentionDeps(directory, restartedUploader, () => NOW + 25 * HOUR),
    onStart: true
  })
  expect(await restarted.retention.startupTick()).not.toBeNull()
  expect(restartedUploader.uploads.some((upload) => upload.key.endsWith('.db'))).toBe(true)
  // One run, not one per restart: a further startup inside the guard does nothing.
  expect(await restarted.retention.startupTick()).toBeNull()
  expect(restartedUploader.uploads.filter((upload) => upload.key.endsWith('.db'))).toHaveLength(1)
  await closeTestAgentSessionDatabase(directory)
})

it('treats only "1" and "true", in any case, as the on-start flag', () => {
  expect(journalRetentionOnStart({ ORCA_JOURNAL_RETENTION_ON_START: '1' })).toBe(true)
  expect(journalRetentionOnStart({ ORCA_JOURNAL_RETENTION_ON_START: 'TRUE' })).toBe(true)
  expect(journalRetentionOnStart({ ORCA_JOURNAL_RETENTION_ON_START: '0' })).toBe(false)
  expect(journalRetentionOnStart({ ORCA_JOURNAL_RETENTION_ON_START: 'no' })).toBe(false)
  expect(journalRetentionOnStart({})).toBe(false)
})

it('a tick that is not due logs the skip with the gate inputs', async () => {
  const directory = freshDirectory()
  await seed(directory, [sessionId(1)], 10)
  const uploader = stubUploader()
  const deps = retentionDeps(directory, uploader, () => NOW)
  const { journalDatabase, retention } = await openRetentionFixture(directory, deps)
  // One due run first, so the gate has a success to compare against.
  await retention.tick()
  vi.mocked(deps.logger.warn).mockClear()
  expect(await retention.tick()).toBeNull()
  const line = vi.mocked(deps.logger.warn).mock.calls.at(-1)
  expect(line?.[0]).toContain('skipped: not due')
  expect(line?.[1]).toMatchObject({ scope: 'journal-retention', due: false, forced: false })
  retention.stop()
  await closeTestAgentSessionDatabase(directory)
})
