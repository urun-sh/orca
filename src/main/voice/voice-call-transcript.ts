// A call's words, posted to the Slack thread its link was asked from: what is new each minute, the
// rest at hang-up, then the whole call as a .txt file.
import type { WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'

export const VOICE_TRANSCRIPT_POST_MS = 60_000
// Under the ~4k characters Slack advises for one message (it truncates at 40k).
export const VOICE_TRANSCRIPT_POST_CHARS = 3_500

/** The thread a call's link was asked from; each rejects when it could not reach it. */
export type VoiceTranscriptThread = {
  post: (text: string) => Promise<void>
  attach: (file: { name: string; text: string; comment: string }) => Promise<void>
}

// A `chat` line is one message in the chat of a meeting the call joined, posted by `from`.
type Line = { who: 'you' | 'bot'; text: string } | { who: 'chat'; from: string; text: string }

/** How the caller is named in the thread: an email's name, never a Slack user id. */
export function callerSpeakerName(by: string): string {
  const name = by.includes('@') ? by.slice(0, by.indexOf('@')) : by
  return !name || /^[UW][A-Z0-9]{6,}$/.test(name) ? 'Caller' : name
}

/** A line cut into pieces of at most `max` characters, at a late enough space when there is one. */
function lineParts(line: string, max: number): string[] {
  const parts: string[] = []
  let rest = line
  while (rest.length > max) {
    const space = rest.lastIndexOf(' ', max)
    // Never between a surrogate pair's halves.
    const cut = space > max / 2 ? space : /[\uDC00-\uDFFF]/.test(rest[max]) ? max - 1 : max
    parts.push(rest.slice(0, cut))
    rest = rest.slice(cut).trimStart()
  }
  return rest ? [...parts, rest] : parts
}

/** Lines as posts of at most `max` characters each, broken between lines, or inside a longer one. */
export function transcriptPosts(lines: string[], max = VOICE_TRANSCRIPT_POST_CHARS): string[] {
  const posts: string[] = []
  let post = ''
  for (const part of lines.flatMap((line) => lineParts(line, max))) {
    if (post && post.length + 1 + part.length > max) {
      posts.push(post)
      post = ''
    }
    post = post ? `${post}\n${part}` : part
  }
  return post ? [...posts, post] : posts
}

/** Collects the bridge's transcript deltas into turns and posts what is new every `everyMs`, the
 *  rest once the bot leg closes, then the whole call as a file. All go out one at a time, in order. */
export function postCallTranscript(
  bridge: WebSocket,
  call: { label: string; caller: string; botName: string },
  thread: VoiceTranscriptThread,
  everyMs = VOICE_TRANSCRIPT_POST_MS,
  now = (): Date => new Date()
): void {
  const startedAt = now()
  const turns: Line[] = []
  // How much is posted: every turn before `turn`, and `chars` of that one (it may still be going).
  let posted = { turn: 0, chars: 0 }
  let sending = Promise.resolve()
  const send = (what: string, act: () => Promise<void>): void => {
    sending = sending
      .then(act)
      .catch((error: unknown) => console.warn(`[voice] ${call.label}: could not ${what}`, error))
  }
  const rendered = (lines: Line[]): string[] =>
    lines
      .map((line) => ({ ...line, text: line.text.trim() }))
      .filter((line) => line.text)
      .map((line) =>
        line.who === 'chat'
          ? `${line.from} in the meeting chat: ${line.text}`
          : `${line.who === 'you' ? call.caller : call.botName}: ${line.text}`
      )
  const flush = (): void => {
    const fresh = turns
      .slice(posted.turn)
      .map((line, at) => (at === 0 ? { ...line, text: line.text.slice(posted.chars) } : line))
    const last = turns.at(-1)
    if (last) {
      posted = { turn: turns.length - 1, chars: last.text.length }
    }
    for (const text of transcriptPosts(rendered(fresh))) {
      send('post the transcript to its thread', () => thread.post(text))
    }
  }
  bridge.on('message', (data, isBinary) => {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type === 'meeting-chat' && typeof frame.text === 'string') {
      // The bot's own posts (`self`) are named as the bot; each message stays its own line.
      const from =
        frame.self === true
          ? call.botName
          : typeof frame.from === 'string' && frame.from
            ? frame.from
            : 'Someone'
      turns.push({ who: 'chat', from, text: frame.text })
      return
    }
    if (frame?.type !== 'transcript' || typeof frame.text !== 'string') {
      return
    }
    const who = frame.who === 'bot' ? 'bot' : frame.who === 'you' ? 'you' : null
    if (!who) {
      return
    }
    const last = turns.at(-1)
    if (last?.who === who) {
      last.text += frame.text
    } else {
      turns.push({ who, text: frame.text })
    }
  })
  const timer = setInterval(flush, everyMs)
  bridge.once('close', () => {
    clearInterval(timer)
    flush()
    const whole = rendered(turns)
    if (whole.length === 0) {
      return
    }
    const endedAt = now()
    const minutes = Math.max(1, Math.round((endedAt.getTime() - startedAt.getTime()) / 60_000))
    const stamp = startedAt.toISOString().slice(0, 16).replace(':', '-')
    const header = `Call with ${call.botName} by ${call.caller}, ${startedAt.toISOString()} to ${endedAt.toISOString()}`
    const file = {
      name: `${call.botName.replace(/[^\w.-]+/g, '-')}-call-${stamp}Z.txt`,
      text: `${header}\n\n${whole.join('\n')}\n`,
      comment: `The whole call (${minutes} min) as a transcript.`
    }
    send("attach the call's transcript to its thread", () => thread.attach(file))
  })
}

/** Call links' threads by grant, from the link until its call starts or the link expires. */
export class VoiceCallThreads {
  readonly #threads = new Map<string, VoiceTranscriptThread>()

  constructor(private readonly ttlMs: number) {}

  hold(grant: string, thread: VoiceTranscriptThread): void {
    this.#threads.set(grant, thread)
    setTimeout(() => this.#threads.delete(grant), this.ttlMs).unref?.()
  }

  /** Posts a picked-up call's words to its link's thread, when its link has one. */
  attach(
    grant: string,
    bridge: WebSocket,
    call: { label: string; by: string; botName: string }
  ): void {
    const thread = this.#threads.get(grant)
    this.#threads.delete(grant)
    if (thread) {
      postCallTranscript(bridge, { ...call, caller: callerSpeakerName(call.by) }, thread)
    }
  }
}
