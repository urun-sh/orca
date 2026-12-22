import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import type { ConnectorBot } from './connector-machine-state.js'

export type StoredConversation = {
  externalId: string
  appId: string
  teamId: string
  channel: string
  // The thread root a post answers in; '' for a DM's top level, where posts go unthreaded.
  threadTs: string
  botId: string
}

export type StoredDelivery = {
  seq: number
  deliveryId: string
  machine: string
  externalId: string
  body: Record<string, unknown>
  state: 'queued' | 'leased' | 'received' | 'done' | 'expired'
  leasedUntil: number
  expiresAt: number
}

export type QueuedPost = {
  key: string
  appId: string
  channel: string
  threadTs: string
  text: string
  attempts: number
  createdAt: number
}

export type PostState = { state: 'queued' | 'sent' | 'failed'; messageTs: string | null }

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS hellos (
  machine TEXT PRIMARY KEY,
  rev INTEGER NOT NULL,
  bots TEXT NOT NULL,
  event_seq INTEGER NOT NULL,
  unsettled_listed INTEGER NOT NULL,
  polled_at INTEGER
);
CREATE TABLE IF NOT EXISTS conversations (
  external_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  team_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  bot_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (app_id, channel, thread_ts)
);
CREATE TABLE IF NOT EXISTS deliveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  delivery_id TEXT NOT NULL UNIQUE,
  machine TEXT NOT NULL,
  external_id TEXT NOT NULL,
  body TEXT NOT NULL,
  state TEXT NOT NULL,
  leased_until INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  result TEXT
);
CREATE INDEX IF NOT EXISTS deliveries_by_machine ON deliveries (machine, state, seq);
CREATE TABLE IF NOT EXISTS posts (
  key TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  channel TEXT NOT NULL,
  thread_ts TEXT NOT NULL,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  sent_at INTEGER,
  message_ts TEXT
);
CREATE INDEX IF NOT EXISTS posts_due ON posts (state, next_at);
CREATE TABLE IF NOT EXISTS seen (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
`

const SEEN_KEEP_MS = 24 * 60 * 60 * 1000

/** Everything the drop-in must keep across a restart: hellos, threads, deliveries and unsent posts. */
export class DropinStore {
  private readonly db: DatabaseSync

  constructor(path: string) {
    if (path !== ':memory:') {
      mkdirSync(dirname(path), { recursive: true })
    }
    this.db = new DatabaseSync(path)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;')
    this.db.exec(SCHEMA)
  }

  close(): void {
    this.db.close()
  }

  /** A revision above every earlier one, across restarts and a lost database alike. */
  nextHelloRev(now: number): number {
    const row = this.db.prepare(`SELECT value FROM meta WHERE key = 'hello_rev'`).get() as
      | { value: number }
      | undefined
    const rev = Math.max((row?.value ?? 0) + 1, now)
    this.db
      .prepare(`INSERT INTO meta (key, value) VALUES ('hello_rev', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value`)
      .run(rev)
    return rev
  }

  saveHello(machine: string, rev: number, bots: readonly ConnectorBot[] | null): void {
    const kept = bots ?? this.hello(machine)?.bots ?? []
    this.db
      .prepare(
        `INSERT INTO hellos (machine, rev, bots, event_seq, unsettled_listed) VALUES (?, ?, ?, -1, 0)
         ON CONFLICT (machine) DO UPDATE SET rev = excluded.rev, bots = excluded.bots, event_seq = -1, unsettled_listed = 0`
      )
      .run(machine, rev, JSON.stringify(kept))
  }

  hello(machine: string): { rev: number; bots: ConnectorBot[]; eventSeq: number; unsettledListed: boolean; polledAt: number | null } | null {
    const row = this.db.prepare(`SELECT * FROM hellos WHERE machine = ?`).get(machine) as
      | { rev: number; bots: string; event_seq: number; unsettled_listed: number; polled_at: number | null }
      | undefined
    return row
      ? {
          rev: row.rev,
          bots: JSON.parse(row.bots) as ConnectorBot[],
          eventSeq: row.event_seq,
          unsettledListed: row.unsettled_listed === 1,
          polledAt: row.polled_at
        }
      : null
  }

  hellos(): { machine: string; bots: ConnectorBot[]; polledAt: number | null }[] {
    const rows = this.db.prepare(`SELECT machine, bots, polled_at FROM hellos`).all() as {
      machine: string
      bots: string
      polled_at: number | null
    }[]
    return rows.map((row) => ({ machine: row.machine, bots: JSON.parse(row.bots) as ConnectorBot[], polledAt: row.polled_at }))
  }

  /** Applies a batch only above this hello's high-water mark; false for a late or repeated one. */
  advanceEventSeq(machine: string, rev: number, seq: number): boolean {
    const result = this.db
      .prepare(`UPDATE hellos SET event_seq = ? WHERE machine = ? AND rev = ? AND event_seq < ?`)
      .run(seq, machine, rev, seq)
    return Number(result.changes) === 1
  }

  markPolled(machine: string, now: number): void {
    this.db.prepare(`UPDATE hellos SET polled_at = ? WHERE machine = ?`).run(now, machine)
  }

  /** The deliveries received but never settled, listed once per hello: on its first poll. */
  takeUnsettled(machine: string, rev: number): { deliveryId: string; externalId: string }[] | null {
    const claimed = this.db
      .prepare(`UPDATE hellos SET unsettled_listed = 1 WHERE machine = ? AND rev = ? AND unsettled_listed = 0`)
      .run(machine, rev)
    if (Number(claimed.changes) !== 1) {
      return null
    }
    const rows = this.db
      .prepare(`SELECT delivery_id, external_id FROM deliveries WHERE machine = ? AND state = 'received' ORDER BY seq`)
      .all(machine) as { delivery_id: string; external_id: string }[]
    return rows.map((row) => ({ deliveryId: row.delivery_id, externalId: row.external_id }))
  }

  conversationByThread(appId: string, channel: string, threadTs: string): StoredConversation | null {
    const row = this.db
      .prepare(`SELECT * FROM conversations WHERE app_id = ? AND channel = ? AND thread_ts = ?`)
      .get(appId, channel, threadTs) as ConversationRow | undefined
    return row ? conversationOf(row) : null
  }

  conversation(externalId: string): StoredConversation | null {
    const row = this.db.prepare(`SELECT * FROM conversations WHERE external_id = ?`).get(externalId) as
      | ConversationRow
      | undefined
    return row ? conversationOf(row) : null
  }

  /** The thread's conversation, replacing any earlier one (a chat gone on the machine). */
  saveConversation(conversation: StoredConversation, now: number): void {
    this.db
      .prepare(
        `INSERT INTO conversations (external_id, app_id, team_id, channel, thread_ts, bot_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (app_id, channel, thread_ts) DO UPDATE SET external_id = excluded.external_id,
           bot_id = excluded.bot_id, created_at = excluded.created_at`
      )
      .run(
        conversation.externalId,
        conversation.appId,
        conversation.teamId,
        conversation.channel,
        conversation.threadTs,
        conversation.botId,
        now
      )
  }

  /** Returns the delivery's seq, which the body carries. */
  addDelivery(delivery: { deliveryId: string; machine: string; externalId: string; body: Record<string, unknown>; expiresAt: number }, now: number): number {
    const result = this.db
      .prepare(
        `INSERT INTO deliveries (delivery_id, machine, external_id, body, state, expires_at, created_at)
         VALUES (?, ?, ?, ?, 'queued', ?, ?)`
      )
      .run(delivery.deliveryId, delivery.machine, delivery.externalId, JSON.stringify(delivery.body), delivery.expiresAt, now)
    return Number(result.lastInsertRowid)
  }

  /** Hands out what is queued, or leased and never received, and leases it for leaseMs. */
  leaseDeliveries(machine: string, now: number, leaseMs: number, limit: number): StoredDelivery[] {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const rows = this.db
        .prepare(
          `SELECT * FROM deliveries WHERE machine = ? AND expires_at > ?
             AND (state = 'queued' OR (state = 'leased' AND leased_until <= ?))
           ORDER BY seq LIMIT ?`
        )
        .all(machine, now, now, limit) as DeliveryRow[]
      const lease = this.db.prepare(`UPDATE deliveries SET state = 'leased', leased_until = ? WHERE seq = ?`)
      for (const row of rows) {
        lease.run(now + leaseMs, row.seq)
      }
      this.db.exec('COMMIT')
      return rows.map((row) => ({ ...deliveryOf(row), state: 'leased', leasedUntil: now + leaseMs }))
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  hasDeliverable(machine: string, now: number): boolean {
    return (
      this.db
        .prepare(
          `SELECT 1 FROM deliveries WHERE machine = ? AND expires_at > ?
             AND (state = 'queued' OR (state = 'leased' AND leased_until <= ?)) LIMIT 1`
        )
        .get(machine, now, now) !== undefined
    )
  }

  /** received only moves a handed-out delivery on; the first done wins. */
  ackReceived(machine: string, deliveryId: string): StoredDelivery | null {
    const result = this.db
      .prepare(`UPDATE deliveries SET state = 'received' WHERE machine = ? AND delivery_id = ? AND state IN ('queued', 'leased')`)
      .run(machine, deliveryId)
    return Number(result.changes) === 1 ? this.delivery(deliveryId) : null
  }

  ackDone(machine: string, deliveryId: string, result: unknown): StoredDelivery | null {
    const changed = this.db
      .prepare(
        `UPDATE deliveries SET state = 'done', result = ? WHERE machine = ? AND delivery_id = ? AND state IN ('queued', 'leased', 'received')`
      )
      .run(JSON.stringify(result), machine, deliveryId)
    return Number(changed.changes) === 1 ? this.delivery(deliveryId) : null
  }

  delivery(deliveryId: string): StoredDelivery | null {
    const row = this.db.prepare(`SELECT * FROM deliveries WHERE delivery_id = ?`).get(deliveryId) as DeliveryRow | undefined
    return row ? deliveryOf(row) : null
  }

  /** Queued or leased deliveries past their deadline (plus grace once leased) expire unreached. */
  expireDeliveries(now: number, leasedGraceMs: number): StoredDelivery[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM deliveries WHERE (state = 'queued' AND expires_at <= ?) OR (state = 'leased' AND expires_at + ? <= ?)`
      )
      .all(now, leasedGraceMs, now) as DeliveryRow[]
    const expire = this.db.prepare(`UPDATE deliveries SET state = 'expired' WHERE seq = ?`)
    for (const row of rows) {
      expire.run(row.seq)
    }
    return rows.map(deliveryOf)
  }

  deliveryCounts(): Record<string, number> {
    const rows = this.db.prepare(`SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state`).all() as {
      state: string
      n: number
    }[]
    return Object.fromEntries(rows.map((row) => [row.state, Number(row.n)]))
  }

  /** One post per key, whatever retries or replays ask for it again. */
  enqueuePost(post: { key: string; appId: string; channel: string; threadTs: string; text: string }, now: number): void {
    this.db
      .prepare(
        `INSERT INTO posts (key, app_id, channel, thread_ts, text, state, next_at, created_at)
         VALUES (?, ?, ?, ?, ?, 'queued', ?, ?) ON CONFLICT (key) DO NOTHING`
      )
      .run(post.key, post.appId, post.channel, post.threadTs, post.text, now, now)
  }

  postState(key: string): PostState | null {
    const row = this.db.prepare(`SELECT state, message_ts FROM posts WHERE key = ?`).get(key) as
      | { state: PostState['state']; message_ts: string | null }
      | undefined
    return row ? { state: row.state, messageTs: row.message_ts } : null
  }

  duePosts(now: number, limit: number): QueuedPost[] {
    const rows = this.db
      .prepare(`SELECT * FROM posts WHERE state = 'queued' AND next_at <= ? ORDER BY created_at LIMIT ?`)
      .all(now, limit) as PostRow[]
    return rows.map(postOf)
  }

  queuedPost(key: string): QueuedPost | null {
    const row = this.db.prepare(`SELECT * FROM posts WHERE key = ? AND state = 'queued'`).get(key) as PostRow | undefined
    return row ? postOf(row) : null
  }

  markPostSent(key: string, messageTs: string, now: number): void {
    this.db
      .prepare(`UPDATE posts SET state = 'sent', message_ts = ?, sent_at = ?, attempts = attempts + 1, last_error = NULL WHERE key = ?`)
      .run(messageTs, now, key)
  }

  retryPost(key: string, error: string, nextAt: number): void {
    this.db.prepare(`UPDATE posts SET attempts = attempts + 1, last_error = ?, next_at = ? WHERE key = ?`).run(error, nextAt, key)
  }

  failPost(key: string, error: string): void {
    this.db.prepare(`UPDATE posts SET state = 'failed', attempts = attempts + 1, last_error = ? WHERE key = ?`).run(error, key)
  }

  postStats(): { queued: number; oldestQueuedAt: number | null; sent: number; failed: number } {
    const queued = this.db.prepare(`SELECT COUNT(*) AS n, MIN(created_at) AS oldest FROM posts WHERE state = 'queued'`).get() as {
      n: number
      oldest: number | null
    }
    const settled = this.db.prepare(`SELECT state, COUNT(*) AS n FROM posts WHERE state != 'queued' GROUP BY state`).all() as {
      state: string
      n: number
    }[]
    const count = (state: string) => Number(settled.find((row) => row.state === state)?.n ?? 0)
    return { queued: Number(queued.n), oldestQueuedAt: queued.oldest, sent: count('sent'), failed: count('failed') }
  }

  /** True the first time a key is seen; Slack redelivers an event it thinks went unacknowledged. */
  firstSight(key: string, now: number): boolean {
    this.db.prepare(`DELETE FROM seen WHERE at < ?`).run(now - SEEN_KEEP_MS)
    const result = this.db.prepare(`INSERT INTO seen (key, at) VALUES (?, ?) ON CONFLICT (key) DO NOTHING`).run(key, now)
    return Number(result.changes) === 1
  }
}

type ConversationRow = {
  external_id: string
  app_id: string
  team_id: string
  channel: string
  thread_ts: string
  bot_id: string
}

type DeliveryRow = {
  seq: number
  delivery_id: string
  machine: string
  external_id: string
  body: string
  state: StoredDelivery['state']
  leased_until: number
  expires_at: number
}

type PostRow = {
  key: string
  app_id: string
  channel: string
  thread_ts: string
  text: string
  attempts: number
  created_at: number
}

function conversationOf(row: ConversationRow): StoredConversation {
  return {
    externalId: row.external_id,
    appId: row.app_id,
    teamId: row.team_id,
    channel: row.channel,
    threadTs: row.thread_ts,
    botId: row.bot_id
  }
}

function deliveryOf(row: DeliveryRow): StoredDelivery {
  return {
    seq: Number(row.seq),
    deliveryId: row.delivery_id,
    machine: row.machine,
    externalId: row.external_id,
    body: JSON.parse(row.body) as Record<string, unknown>,
    state: row.state,
    leasedUntil: Number(row.leased_until),
    expiresAt: Number(row.expires_at)
  }
}

function postOf(row: PostRow): QueuedPost {
  return {
    key: row.key,
    appId: row.app_id,
    channel: row.channel,
    threadTs: row.thread_ts,
    text: row.text,
    attempts: Number(row.attempts),
    createdAt: Number(row.created_at)
  }
}
