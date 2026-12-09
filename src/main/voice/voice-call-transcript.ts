// A call's words, posted to the Slack thread its link was asked from: in batches while it runs, the rest at hang-up.
import type { WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'

export const VOICE_TRANSCRIPT_POST_MS = 60_000

/** Posts one batch of transcript lines where the call's link was asked for; rejects when it could not. */
export type VoiceTranscriptPost = (text: string) => Promise<void>

type Line = { who: 'you' | 'bot'; text: string }

/** How the caller is named in the thread: an email's name, never a Slack user id. */
export function callerSpeakerName(by: string): string {
  const name = by.includes('@') ? by.slice(0, by.indexOf('@')) : by
  return !name || /^[UW][A-Z0-9]{6,}$/.test(name) ? 'Caller' : name
}

/** Collects the bridge's transcript deltas into turns and posts what is new every `everyMs`, then
 *  the rest once the bot leg closes. Posts go out one at a time, in order. */
export function postCallTranscript(
  bridge: WebSocket,
  call: { label: string; caller: string; botName: string },
  post: VoiceTranscriptPost,
  everyMs = VOICE_TRANSCRIPT_POST_MS
): void {
  const lines: Line[] = []
  let posting = Promise.resolve()
  const flush = (): void => {
    const text = lines
      .splice(0)
      .map((line) => ({ ...line, text: line.text.trim() }))
      .filter((line) => line.text)
      .map((line) => `${line.who === 'you' ? call.caller : call.botName}: ${line.text}`)
      .join('\n')
    if (text) {
      posting = posting
        .then(() => post(text))
        .catch((error: unknown) =>
          console.warn(`[voice] ${call.label}: could not post the transcript to its thread`, error)
        )
    }
  }
  bridge.on('message', (data, isBinary) => {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type !== 'transcript' || typeof frame.text !== 'string') {
      return
    }
    const who = frame.who === 'bot' ? 'bot' : frame.who === 'you' ? 'you' : null
    if (!who) {
      return
    }
    const last = lines.at(-1)
    if (last?.who === who) {
      last.text += frame.text
    } else {
      lines.push({ who, text: frame.text })
    }
  })
  const timer = setInterval(flush, everyMs)
  bridge.once('close', () => {
    clearInterval(timer)
    flush()
  })
}

/** Call links' threads by grant, from the link until its call starts or the link expires. */
export class VoiceCallThreads {
  readonly #posts = new Map<string, VoiceTranscriptPost>()

  constructor(private readonly ttlMs: number) {}

  hold(grant: string, post: VoiceTranscriptPost): void {
    this.#posts.set(grant, post)
    setTimeout(() => this.#posts.delete(grant), this.ttlMs).unref?.()
  }

  /** Posts a picked-up call's words to its link's thread, when its link has one. */
  attach(
    grant: string,
    bridge: WebSocket,
    call: { label: string; by: string; botName: string }
  ): void {
    const post = this.#posts.get(grant)
    this.#posts.delete(grant)
    if (post) {
      postCallTranscript(bridge, { ...call, caller: callerSpeakerName(call.by) }, post)
    }
  }
}
