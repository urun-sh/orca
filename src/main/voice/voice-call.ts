// One voice call: the browser's mic goes to uRun GPT-Live, each delegation runs as a turn in the
// bot's chat, and the bot's answer goes back to be spoken.
//
//   browser PCM16 --> session.input_audio.append        session.output_audio.delta --> browser
//   session.input_transcript.delta (kept) + session.delegation.created --> runTurn(request)
//   bot's answer --> session.commentary.append (spoken), under the delegation's id
import {
  chunkAppendText,
  gptLiveAudioAppend,
  gptLiveContextAppend,
  GptLiveTranscript,
  type GptLiveServerEvent
} from './gpt-live-protocol'
import type { GptLiveConnectOptions, GptLiveSession } from './gpt-live-connection'

// Trailing transcript deltas can land just after the delegation that they belong to.
const DELEGATION_SETTLE_MS = 300

/** What the page hears besides audio: the words both ways and what the bot is doing. */
export type VoiceCallNotice =
  | { type: 'ready' }
  | { type: 'transcript'; who: 'you' | 'bot'; text: string }
  | { type: 'working'; request: string }
  | { type: 'answered'; text: string }
  | { type: 'ended'; reason: string }

/** Where the bot's voice goes besides the page, for video it drives: an LTX avatar, the way the
 *  admin panel's LTX voice panel turns a voice line's words into the stream's scene prompts. None
 *  is built yet; the page's `?video=ltx` reserves the slot. */
export type VoiceVideoSink = {
  /** The bot's spoken words as they stream, the text the avatar says. */
  botSaid: (delta: string) => void
  /** The same speech as PCM16 at 24 kHz mono, for lip sync. */
  botAudio: (pcm: Buffer) => void
  end: () => void
}

export type VoiceCallDeps = {
  botName: string
  connect: (
    options: Pick<GptLiveConnectOptions, 'instructions' | 'onEvent' | 'onClose'>
  ) => Promise<GptLiveSession>
  /** Runs the spoken request as a turn in the bot's chat; resolves with what the bot answered. */
  runTurn: (request: string) => Promise<string>
  sendAudio: (pcm: Buffer) => void
  notify: (notice: VoiceCallNotice) => void
  video?: VoiceVideoSink
  settleMs?: number
}

export function voiceCallInstructions(botName: string): string {
  return `You are the voice of ${botName}, an Orca bot. You do not do the work yourself; ${botName} does, in its own chat, with its own tools.

When the person asks for anything that needs ${botName} (a question about their work, code, tickets, Slack, anything it would act on), delegate it. Delegate once per request, then keep talking naturally until the result arrives.

Results arrive as commentary. Treat the final one as the answer: say it in your own short spoken words. Quiet notes are context only; do not read them aloud.

Speak briefly and plainly. Never read out code, links or long lists: summarise them and say the details are in the Slack thread. If a request is ambiguous, ask one short question before delegating.`
}

/** How a spoken request reaches the bot, so its answer is written to be read aloud. */
export function voiceRequestText(request: string): string {
  return `(Said out loud on a voice call with you; speech-to-text, so expect small transcription errors.)

${request}

End with a short final message written to be spoken: plain sentences, no markdown, no code, no long lists, no raw links. Lead with the outcome.`
}

export class VoiceCall {
  private readonly transcript = new GptLiveTranscript()
  private ended = false

  private constructor(
    private readonly deps: VoiceCallDeps,
    private session: GptLiveSession | null = null
  ) {}

  static async start(deps: VoiceCallDeps): Promise<VoiceCall> {
    const call = new VoiceCall(deps)
    call.session = await deps.connect({
      instructions: voiceCallInstructions(deps.botName),
      onEvent: (event) => call.onEvent(event),
      onClose: (_code, reason) => call.end(reason || 'closed')
    })
    return call
  }

  /** The browser's mic, PCM16 at 24 kHz mono. */
  audio(pcm: Buffer): void {
    if (!this.ended) {
      this.session?.send(gptLiveAudioAppend(pcm))
    }
  }

  end(reason: string): void {
    if (this.ended) {
      return
    }
    this.ended = true
    this.session?.close()
    this.deps.video?.end()
    this.deps.notify({ type: 'ended', reason })
  }

  private onEvent(event: GptLiveServerEvent): void {
    switch (event.type) {
      case 'session.input_transcript.delta':
        this.transcript.add(event.delta)
        this.deps.notify({ type: 'transcript', who: 'you', text: event.delta })
        break
      case 'session.output_transcript.delta':
        this.deps.notify({ type: 'transcript', who: 'bot', text: event.delta })
        this.deps.video?.botSaid(event.delta)
        break
      case 'session.output_audio.delta': {
        const pcm = Buffer.from(event.audio, 'base64')
        this.deps.sendAudio(pcm)
        this.deps.video?.botAudio(pcm)
        break
      }
      case 'session.delegation.created':
        setTimeout(() => void this.delegate(event.id), this.deps.settleMs ?? DELEGATION_SETTLE_MS)
        break
      case 'session.closed':
        this.end(event.reason || 'closed')
        break
      default:
        break
    }
  }

  private async delegate(id: string): Promise<void> {
    const request = this.transcript.take()
    if (!request) {
      this.speak(id, 'I did not catch a request to run.')
      return
    }
    this.deps.notify({ type: 'working', request })
    let answer: string
    try {
      answer = (await this.deps.runTurn(request)).trim()
    } catch (error) {
      const why = error instanceof Error ? error.message : String(error)
      this.speak(id, `${this.deps.botName} could not take that request (${why}). Say so briefly.`)
      return
    }
    this.deps.notify({ type: 'answered', text: answer })
    this.speak(
      id,
      `${this.deps.botName} finished. Its final message follows; say it in short spoken words.\n\n${answer || `${this.deps.botName} finished without a written answer.`}`
    )
  }

  private speak(delegationId: string, text: string): void {
    if (this.ended) {
      return
    }
    for (const chunk of chunkAppendText(text)) {
      this.session?.send(gptLiveContextAppend('commentary', chunk, delegationId))
    }
  }
}
