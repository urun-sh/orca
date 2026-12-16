import type { DropinStore, PostState, QueuedPost } from './dropin-store.js'
import { isPermanentPostError, type SlackCall } from './slack-web-api.js'

const DRAIN_INTERVAL_MS = 1_000
const DRAIN_BATCH = 20
const MAX_BACKOFF_MS = 5 * 60_000
// A post Slack would not take for a day is dropped; /healthz has been failing on it long before.
const GIVE_UP_AFTER_MS = 24 * 60 * 60_000

/** Every Slack post goes through here: written to the queue first, then sent with retries until Slack takes it. */
export class SlackPostQueue {
  private readonly inFlight = new Set<string>()
  private timer: NodeJS.Timeout | undefined
  private draining = false

  constructor(
    private readonly store: DropinStore,
    private readonly call: SlackCall,
    private readonly botTokenOf: (appId: string) => string | null,
    private readonly now: () => number = Date.now
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.drain(), DRAIN_INTERVAL_MS)
    this.timer.unref()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }

  /** Queues the post (once per key) and tries it at once; the answer says whether Slack took it yet. */
  async post(post: { key: string; appId: string; channel: string; threadTs: string; text: string }): Promise<PostState> {
    this.store.enqueuePost(post, this.now())
    const queued = this.store.queuedPost(post.key)
    if (queued) {
      await this.send(queued)
    }
    return this.store.postState(post.key) ?? { state: 'queued', messageTs: null }
  }

  async drain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      for (const post of this.store.duePosts(this.now(), DRAIN_BATCH)) {
        await this.send(post)
      }
    } catch (error) {
      console.error(JSON.stringify({ event: 'post_drain_failed', error: String(error) }))
    } finally {
      this.draining = false
    }
  }

  private async send(post: QueuedPost): Promise<void> {
    if (this.inFlight.has(post.key)) return
    this.inFlight.add(post.key)
    try {
      const token = this.botTokenOf(post.appId)
      if (!token) {
        this.store.failPost(post.key, 'app_not_configured')
        return
      }
      const result = await this.call('chat.postMessage', token, {
        channel: post.channel,
        text: post.text,
        ...(post.threadTs ? { thread_ts: post.threadTs } : {}),
        unfurl_links: false,
        unfurl_media: false
      })
      const now = this.now()
      if (result.ok) {
        this.store.markPostSent(post.key, String(result.data.ts ?? ''), now)
        return
      }
      if (isPermanentPostError(result.error) || now - post.createdAt > GIVE_UP_AFTER_MS) {
        this.store.failPost(post.key, result.error)
        console.warn(JSON.stringify({ event: 'post_failed', key: post.key, app: post.appId, error: result.error }))
        return
      }
      const backoff = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** Math.min(post.attempts, 16))
      this.store.retryPost(post.key, result.error, now + Math.max(backoff, result.retryAfterMs ?? 0))
    } finally {
      this.inFlight.delete(post.key)
    }
  }
}
