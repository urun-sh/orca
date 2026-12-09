import { z } from 'zod'

// uRun GPT-Live wire protocol (`GET /v1/live/sessions`, OpenAI's public GPT-Live dialect), ported
// from the urun-live omp extension (MIT): the same frames, so both clients stay spec-exact.

export const GPT_LIVE_MODEL = 'voice-agent'
/** The only audio the hub speaks: mono PCM16 at 24 kHz. */
export const GPT_LIVE_SAMPLE_RATE = 24_000
/** Per-append cap the hub enforces on `session.*.append` content. */
export const GPT_LIVE_MAX_APPEND_CHARS = 2_000
export const GPT_LIVE_DEFAULT_BASE_URL = 'https://inference.urun.sh'
export const GPT_LIVE_SESSIONS_PATH = '/v1/live/sessions'

export type GptLiveServerEvent =
  | { type: 'session.queued'; position: number | null; depth: number | null }
  | { type: 'session.started'; sessionId: string }
  | { type: 'session.input_transcript.delta'; delta: string }
  | { type: 'session.output_transcript.delta'; delta: string }
  | { type: 'session.output_audio.delta'; audio: string }
  /** Carries no utterance: the request is what the user said since the last one. */
  | { type: 'session.delegation.created'; id: string }
  | { type: 'session.closed'; reason: string }
  | { type: 'error'; code: string; message: string }
  | { type: 'other'; wireType: string }

const Text = z.string().catch('')
const Frame = z.object({ type: z.string() }).passthrough()
const Queued = z.object({
  position: z.number().nullable().catch(null),
  depth: z.number().nullable().catch(null)
})
const Started = z.object({ session: z.object({ id: Text }).catch({ id: '' }) })
const Delta = z.object({ delta: Text })
const Delegation = z.object({ delegation: z.object({ id: z.string().min(1) }) })
const Closed = z.object({ reason: Text })
const Failure = z.object({
  error: z.object({ code: Text, message: Text }).catch({ code: '', message: '' })
})

/** One server frame; undefined when it is not a JSON object with a string `type`. */
export function parseGptLiveEvent(raw: string): GptLiveServerEvent | undefined {
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return undefined
  }
  const frame = Frame.safeParse(json)
  if (!frame.success) {
    return undefined
  }
  const parsed = frame.data
  switch (parsed.type) {
    case 'session.queued':
      return { type: 'session.queued', ...Queued.parse(parsed) }
    case 'session.started':
      return { type: 'session.started', sessionId: Started.parse(parsed).session.id }
    case 'session.input_transcript.delta':
    case 'session.output_transcript.delta':
      return { type: parsed.type, delta: Delta.parse(parsed).delta }
    case 'session.output_audio.delta':
      return { type: 'session.output_audio.delta', audio: Delta.parse(parsed).delta }
    case 'session.delegation.created': {
      const delegation = Delegation.safeParse(parsed)
      return delegation.success
        ? { type: 'session.delegation.created', id: delegation.data.delegation.id }
        : undefined
    }
    case 'session.closed':
      return { type: 'session.closed', reason: Closed.parse(parsed).reason }
    case 'error': {
      const { code, message } = Failure.parse(parsed).error
      return { type: 'error', code, message: message || 'unknown error' }
    }
    default:
      return { type: 'other', wireType: parsed.type }
  }
}

/** The mandatory first client frame: model and config ride `session.start`, never the URL. */
export function gptLiveSessionStart(instructions: string): string {
  return JSON.stringify({
    type: 'session.start',
    event_id: 'event_start',
    session: {
      model: GPT_LIVE_MODEL,
      instructions,
      audio: { format: { type: 'audio/pcm', rate: GPT_LIVE_SAMPLE_RATE } },
      delegation: { type: 'client' }
    }
  })
}

export function gptLiveAudioAppend(pcm: Uint8Array): string {
  return JSON.stringify({
    type: 'session.input_audio.append',
    audio: Buffer.from(pcm).toString('base64')
  })
}

export function gptLiveSessionClose(): string {
  return JSON.stringify({ type: 'session.close' })
}

/** Pieces the hub accepts per append, cut at whitespace where it can. */
export function chunkAppendText(text: string, limit = GPT_LIVE_MAX_APPEND_CHARS): string[] {
  const chunks: string[] = []
  let rest = text.trim()
  while (rest.length > limit) {
    let cut = rest.lastIndexOf('\n', limit)
    if (cut < limit / 2) {
      cut = rest.lastIndexOf(' ', limit)
    }
    if (cut < limit / 2) {
      cut = limit
    }
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) {
    chunks.push(rest)
  }
  return chunks
}

/** `commentary` is spoken, `thinking` is quiet context; the id must be one the session announced. */
export function gptLiveContextAppend(
  channel: 'commentary' | 'thinking',
  content: string,
  delegationId: string
): string {
  return JSON.stringify({ type: `session.${channel}.append`, content, delegation_id: delegationId })
}

/** A delegation's request, rebuilt from the user speech heard since the previous one was taken. */
export class GptLiveTranscript {
  private pending = ''
  private history = ''

  add(delta: string): void {
    this.pending += delta
    this.history = (this.history + delta).slice(-4_000)
  }

  /** Falls back to the recent speech when nothing new was heard. */
  take(): string {
    const pending = collapse(this.pending)
    this.pending = ''
    return pending || collapse(this.history.slice(-600))
  }
}

function collapse(text: string): string {
  return text.replaceAll(/\s+/g, ' ').trim()
}
