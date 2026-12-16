// Slack Web API calls with a bot or app token. A 429 or 5xx is retryable and says when; a Slack
// error code is returned as it is, for the caller to judge.
export type SlackCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string; retryAfterMs: number | null }

const SLACK_API = 'https://slack.com/api/'
const CALL_TIMEOUT_MS = 15_000

export type SlackCall = (method: string, token: string, body: Record<string, unknown>) => Promise<SlackCallResult>

export function createSlackCall(fetchImpl: typeof fetch = fetch): SlackCall {
  return async (method, token, body) => {
    let response: Response
    try {
      response = await fetchImpl(SLACK_API + method, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json; charset=utf-8' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(CALL_TIMEOUT_MS)
      })
    } catch (error) {
      return { ok: false, error: `network: ${error instanceof Error ? error.message : String(error)}`, retryAfterMs: null }
    }
    if (response.status === 429) {
      const seconds = Number(response.headers.get('retry-after') ?? '1')
      return { ok: false, error: 'ratelimited', retryAfterMs: (Number.isFinite(seconds) ? seconds : 1) * 1000 }
    }
    if (response.status >= 500) {
      return { ok: false, error: `http_${response.status}`, retryAfterMs: null }
    }
    const data = (await response.json().catch(() => null)) as Record<string, unknown> | null
    if (!data) {
      return { ok: false, error: `http_${response.status}_unreadable`, retryAfterMs: null }
    }
    return data.ok === true ? { ok: true, data } : { ok: false, error: String(data.error ?? 'unknown_error'), retryAfterMs: null }
  }
}

// Errors no retry fixes: the post is dropped and counted.
const PERMANENT_POST_ERRORS = new Set([
  'channel_not_found',
  'is_archived',
  'msg_too_long',
  'no_text',
  'not_in_channel',
  'invalid_blocks',
  'cannot_reply_to_message',
  'thread_not_found'
])

export function isPermanentPostError(error: string): boolean {
  return PERMANENT_POST_ERRORS.has(error)
}
