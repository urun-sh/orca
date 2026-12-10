// How a live call's media crosses this host: verbatim over the call socket, or, while the browser's
// WebRTC leg is connected, the bot's voice, captions, avatar video and shared screen over that leg
// and the caller's mic and screen control (control and input frames) back from it. Bot frames are tagged binary after it acks
// {type:'media',video:'h264'}: 0 PCM, 1 an avatar access unit, 2 a shared-screen access unit.
import { setTimeout as delay } from 'node:timers/promises'
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceRtc } from './voice-rtc'

const BRIDGE_TAG_PCM = 0
const BRIDGE_TAG_H264 = 1
const BRIDGE_TAG_SCREEN = 2
// Signaling and caption frames are small; anything bigger (a camera frame, a video frame) is neither.
const SMALL_FRAME_BYTES = 16 * 1024
// Host candidates gather in milliseconds; the call must not wait on a leg that never offers.
const OFFER_TIMEOUT_MS = 5_000
// Text frames a call socket keeps until pipeCall takes it; a page or bot sends a few in that time.
const EARLY_FRAMES_MAX = 64

type VideoCodec = 'h264' | 'jpeg'

export class VoiceRtcLeg {
  #bridge: WebSocket | null = null
  // What the bot was last asked for, and what it last acked.
  #asked: VideoCodec = 'jpeg'
  #tagged = false

  constructor(readonly rtc: VoiceRtc) {}

  /** The bot's leg is live: mic and video negotiation can reach it. */
  attach(bridge: WebSocket): void {
    this.#bridge = bridge
    this.syncVideo()
  }

  mic(pcm: Buffer): void {
    const bridge = this.#bridge
    if (bridge && bridge.readyState === bridge.OPEN) {
      bridge.send(pcm)
    }
  }

  /** A frame from the caller's 'control' channel (taking the bot's shared screen, and input to it),
   *  to the bot as the call socket would carry it; any other frame type stays here. */
  control(text: string): void {
    const bridge = this.#bridge
    const bytes = Buffer.from(text)
    const type = bytes.length <= SMALL_FRAME_BYTES ? parseBridgeFrame(bytes)?.type : undefined
    if ((type === 'control' || type === 'input') && bridge && bridge.readyState === bridge.OPEN) {
      bridge.send(text)
    }
  }

  /** Asks the bot for H.264 while the leg is connected and took video, JPEG on the call socket
   *  otherwise. */
  syncVideo(): void {
    const bridge = this.#bridge
    const want: VideoCodec = this.rtc.connected && this.rtc.takesVideo ? 'h264' : 'jpeg'
    if (want === this.#asked || !bridge || bridge.readyState !== bridge.OPEN) {
      return
    }
    this.#asked = want
    bridge.send(JSON.stringify({ type: 'media', video: want }))
  }

  /** What the call socket carries of a bot frame: null when the leg took it, untagged PCM when the
   *  bot still tags frames after the leg dropped. */
  fromBot(data: RawData, isBinary: boolean): RawData | null {
    if (!isBinary) {
      const frame = smallFrame(data, isBinary)
      if (frame?.type === 'media') {
        this.#tagged = frame.video === 'h264'
        return null
      }
      return frame?.type === 'transcript' && this.rtc.sendCaption(String(data)) ? null : data
    }
    const bytes = data as Buffer
    const tag = this.#tagged ? bytes[0] : BRIDGE_TAG_PCM
    const body = this.#tagged ? bytes.subarray(1) : bytes
    if (tag === BRIDGE_TAG_H264) {
      if (this.rtc.connected) {
        this.rtc.sendVideo(body)
      }
      return null
    }
    if (tag === BRIDGE_TAG_SCREEN) {
      // Dropped by a leg without the screen track: an older page, which never asked for it.
      if (this.rtc.connected) {
        this.rtc.sendScreen(body)
      }
      return null
    }
    if (tag !== BRIDGE_TAG_PCM) {
      return null
    }
    if (!this.rtc.connected) {
      return body
    }
    this.rtc.sendVoice(body)
    return null
  }
}

/** The call's WebRTC leg, its offer already on the call socket; null when this host cannot open
 *  one, or the caller's grant (`verifying`, null when refused) is not accepted, so the call stays
 *  on the socket. The leg gathers while the grant is checked; the offer waits for it. The browser
 *  answers with {type:'rtc.answer',sdp} and gives up with {type:'rtc.close'}. One log line says
 *  how long each step took. */
export async function openVoiceRtcLeg(
  browser: WebSocket,
  label: () => string,
  options: { screen: boolean },
  verifying: Promise<unknown>
): Promise<VoiceRtcLeg | null> {
  const startedAt = Date.now()
  const times: { verified?: number; built?: number; host?: number; gathered?: number } = {}
  const admitted = verifying.then(
    (grant) => {
      times.verified = Date.now()
      return grant !== null
    },
    () => false
  )
  const steps = (): string => {
    const since = (stamp?: number, from?: number): string =>
      stamp === undefined || from === undefined ? 'none' : `${stamp - from} ms`
    return `verify ${since(times.verified, startedAt)}, peer ${since(times.built, startedAt)}, gather ${since(times.gathered, times.built)} (host ${since(times.host, times.built)})`
  }
  let leg: VoiceRtcLeg | null = null
  try {
    // Loaded on the first WebRTC call: the runtime listener starts without it.
    const { VoiceRtc, voiceRtcConfigFromEnv } = await import('./voice-rtc')
    const rtc = new VoiceRtc(voiceRtcConfigFromEnv(), options, {
      mic: (pcm) => leg?.mic(pcm),
      connected: (connected) => {
        console.warn(
          `[voice] ${label()}: WebRTC ${connected ? 'connected' : 'lost; on the call socket'}`
        )
        leg?.syncVideo()
      },
      control: (text) => leg?.control(text)
    })
    times.built = Date.now()
    leg = new VoiceRtcLeg(rtc)
    if (browser.readyState !== browser.OPEN) {
      throw new Error('the caller left while the leg opened')
    }
    browser.once('close', () => rtc.close())
    browser.on('message', (data, isBinary) => {
      const frame = smallFrame(data, isBinary)
      if (frame?.type === 'rtc.answer' && typeof frame.sdp === 'string') {
        rtc.answer(frame.sdp).catch((error: unknown) => {
          console.warn(`[voice] ${label()}: WebRTC answer refused: ${String(error)}`)
          rtc.close()
        })
      } else if (frame?.type === 'rtc.close') {
        rtc.close()
        leg?.syncVideo()
      }
    })
    const sdp = await Promise.race([
      rtc.offer(),
      delay(OFFER_TIMEOUT_MS).then(() => {
        throw new Error(`no ICE candidates within ${OFFER_TIMEOUT_MS} ms`)
      })
    ])
    times.gathered = Date.now()
    times.host = rtc.firstCandidateAt.get('host')
    if (!(await admitted)) {
      throw new Error('the caller was not admitted')
    }
    if (browser.readyState === browser.OPEN) {
      browser.send(JSON.stringify({ type: 'rtc.offer', sdp }))
    }
    console.warn(
      `[voice] ${label()}: offer ${Date.now() - startedAt} ms after the start frame; ${steps()}`
    )
    return leg
  } catch (error) {
    console.warn(
      `[voice] ${label()}: no WebRTC leg, staying on the call socket: ${String(error)}; ${steps()}`
    )
    leg?.rtc.close()
    return null
  }
}

function smallFrame(data: RawData, isBinary: boolean): Record<string, unknown> | null {
  return !isBinary && (data as Buffer).length <= SMALL_FRAME_BYTES ? parseBridgeFrame(data) : null
}

/** A call socket's text frames held from now until pipeCall takes it: the caller answers ready and
 *  the bot speaks while the WebRTC leg may still be settling. */
export class EarlyFrames {
  readonly #frames: { data: RawData; isBinary: boolean }[] = []
  readonly #hold = (data: RawData, isBinary: boolean): void => {
    if (!isBinary && this.#frames.length < EARLY_FRAMES_MAX) {
      this.#frames.push({ data, isBinary })
    }
  }

  constructor(readonly socket: WebSocket) {
    socket.on('message', this.#hold)
  }

  /** Stops holding: `listener` gets the held frames now, then every later one. */
  release(listener: (data: RawData, isBinary: boolean) => void): void {
    this.socket.off('message', this.#hold)
    for (const frame of this.#frames.splice(0)) {
      listener(frame.data, frame.isBinary)
    }
    this.socket.on('message', listener)
  }
}

/** Frames both ways, through the WebRTC leg where it carries them, starting with those held since
 *  pickup; either side closing or failing closes the other. */
export function pipeCall(
  early: { browser: EarlyFrames; bridge: EarlyFrames },
  leg: VoiceRtcLeg | null
): void {
  const browser = early.browser.socket
  const bridge = early.bridge.socket
  early.browser.release((data, isBinary) => {
    const type = leg ? smallFrame(data, isBinary)?.type : undefined
    // The leg's own signaling stays here.
    if (
      bridge.readyState === bridge.OPEN &&
      !(typeof type === 'string' && type.startsWith('rtc.'))
    ) {
      bridge.send(data, { binary: isBinary })
    }
  })
  early.bridge.release((data, isBinary) => {
    const out = leg ? leg.fromBot(data, isBinary) : data
    if (out !== null && browser.readyState === browser.OPEN) {
      browser.send(out, { binary: isBinary })
    }
  })
  for (const [from, to] of [
    [browser, bridge],
    [bridge, browser]
  ]) {
    from.on('close', () => to.close(1000))
    from.on('error', () => to.terminate())
  }
  leg?.attach(bridge)
}
