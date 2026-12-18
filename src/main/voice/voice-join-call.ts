// A bot in someone else's meeting. Orca dials the bot as for any voice call (voice-dial.ts), but the
// command it hands the bot's chat is `/urun-live join <url> --relay <bridge>`: the bot's urun-live
// joins the meeting from a browser in a uRun sandbox and runs the call itself. The bridge then
// carries only the room's text frames (how the join goes, the call's words, ended) up to Orca, which
// posts them to the thread that asked; `stop` down the bridge makes the room leave.
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import { postCallTranscript, type VoiceTranscriptThread } from './voice-call-transcript'
import type { MeetingJoin, VoiceDialer, VoiceDialResult } from './voice-dial'

/** How long a room gets to leave after `stop` before Orca drops the bridge itself. */
const LEAVE_GRACE_MS = 30_000

/** `url` as one https link the bot's urun-live can be handed, else null. Which services it can join
 *  is urun-live's to say: it refuses the rest, naming the ones it supports. */
export function meetingLink(url: string): string | null {
  const text = url.trim().replace(/^<(.*)>$/, '$1')
  if (/\s/.test(text) || !URL.canParse(text)) {
    return null
  }
  return new URL(text).protocol === 'https:' ? text : null
}

export type JoinCallRequest = {
  bot: { id: string; name: string }
  meeting: MeetingJoin
  /** Dials the bot with the join command; the dial's peer is the room's relay. */
  dial: (meeting: MeetingJoin, dialer: VoiceDialer) => Promise<VoiceDialResult>
  /** Where the person who asked hears how the join went and the call's words. */
  thread?: VoiceTranscriptThread
}

type JoinState = 'joining' | 'live' | 'leaving' | 'ended'

export class JoinCall {
  state: JoinState = 'joining'
  readonly label: string
  #peer: WebSocket | null = null
  /** The room's last status: a room that ends before its call starts says why as one. */
  #lastStatus = ''
  readonly #goneListeners = new Set<() => void>()
  readonly #ended = Promise.withResolvers<void>()

  constructor(
    private readonly request: JoinCallRequest,
    private readonly onEnd: () => void
  ) {
    this.label = `meeting ${request.meeting.url} for ${request.bot.name}`
  }

  get ended(): Promise<void> {
    return this.#ended.promise
  }

  async run(): Promise<void> {
    try {
      const dialed = await this.request.dial(this.request.meeting, this.#dialer())
      if ('failed' in dialed) {
        console.warn(`[join] ${this.label}: ${dialed.failed}`)
        if (this.state !== 'leaving' && dialed.failed !== this.#lastStatus) {
          this.#say(`I didn't get into the meeting: ${dialed.failed}`)
        }
        return
      }
      const peer = dialed.peer
      this.#peer = peer
      const closed = new Promise<void>((resolve) => peer.once('close', () => resolve()))
      peer.on('error', () => peer.terminate())
      peer.on('message', (data: RawData, isBinary: boolean) => this.#status(data, isBinary))
      if (this.request.thread) {
        postCallTranscript(
          peer,
          { label: this.label, botName: this.request.bot.name, caller: 'Meeting' },
          this.request.thread
        )
      }
      if (this.state === 'leaving') {
        this.#stop(peer)
      } else {
        this.state = 'live'
      }
      await closed
    } catch (error) {
      this.#say(
        `I couldn't stay in the meeting: ${error instanceof Error ? error.message : String(error)}`
      )
      console.warn(`[join] ${this.label} failed`, error)
    } finally {
      this.state = 'ended'
      this.onEnd()
      this.#ended.resolve()
    }
  }

  /** Hangs up: the room leaves the meeting and ends its call; before the dial pairs, the dial stops. */
  leave(reason: string): void {
    if (this.state === 'leaving' || this.state === 'ended') {
      return
    }
    console.warn(`[join] ${this.label}: leaving (${reason})`)
    this.state = 'leaving'
    if (this.#peer) {
      this.#stop(this.#peer)
      return
    }
    for (const listener of this.#goneListeners) {
      listener()
    }
  }

  #stop(peer: WebSocket): void {
    if (peer.readyState === peer.OPEN) {
      peer.send(JSON.stringify({ type: 'stop' }))
    }
    const timer = setTimeout(() => peer.terminate(), LEAVE_GRACE_MS)
    timer.unref?.()
    peer.once('close', () => clearTimeout(timer))
  }

  #dialer(): VoiceDialer {
    return {
      status: (text) => console.warn(`[join] ${this.label}: ${text}`),
      // Until its call starts, the room's frames are its statuses: how the join goes.
      forward: (data, isBinary) => this.#status(data, isBinary),
      gone: () => this.state === 'leaving',
      onGone: (listener) => {
        this.#goneListeners.add(listener)
        return () => this.#goneListeners.delete(listener)
      }
    }
  }

  #status(data: RawData, isBinary: boolean): void {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type === 'status' && typeof frame.text === 'string') {
      this.#lastStatus = frame.text
      this.#say(frame.text)
    }
  }

  #say(text: string): void {
    console.warn(`[join] ${this.label}: ${text}`)
    void this.request.thread?.post(text).catch((error: unknown) => {
      console.warn(`[join] ${this.label}: could not post to the thread: ${String(error)}`)
    })
  }
}

/** The meetings this host's bots are in: one per bot. Each meeting's browser runs in a uRun
 *  sandbox, so this host carries no browser and no cap of its own. */
export class JoinCalls {
  readonly #calls = new Map<string, JoinCall>()

  /** Starts joining; throws with the reason when the bot is already in a meeting. */
  join(request: JoinCallRequest): JoinCall {
    const current = this.#calls.get(request.bot.id)
    if (current) {
      throw new Error(
        `${request.bot.name} is already in a meeting (${current.state}); leave it first`
      )
    }
    const call = new JoinCall(request, () => {
      if (this.#calls.get(request.bot.id) === call) {
        this.#calls.delete(request.bot.id)
      }
    })
    this.#calls.set(request.bot.id, call)
    void call.run()
    return call
  }

  /** Hangs up the bot's meeting; null when it is in none. */
  leave(botId: string): JoinCall | null {
    const call = this.#calls.get(botId) ?? null
    call?.leave('asked to leave')
    return call
  }
}
