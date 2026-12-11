// How a live call's media crosses this host: only over the browser's WebRTC leg. The bot's voice,
// captions, avatar video and shared screen go out on the leg, and the caller's mic and screen
// control (control and input frames) come back from it; the call socket carries signaling, the
// bot's control frames, and captions the data channel cannot take. Bot frames are tagged binary
// after it acks {type:'media',video:'h264'}: 0 PCM, 1 an avatar access unit, 2 a shared-screen
// access unit.
import { setTimeout as delay } from 'node:timers/promises'
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceRtc } from './voice-rtc'

const BRIDGE_TAG_PCM = 0
const BRIDGE_TAG_H264 = 1
const BRIDGE_TAG_SCREEN = 2
// Signaling and caption frames are small; anything bigger (a video frame) is neither.
const SMALL_FRAME_BYTES = 16 * 1024
// Host candidates and the TURN allocation settle in well under a second; the call must not wait on
// a leg that never offers.
const OFFER_TIMEOUT_MS = 5_000

export class VoiceRtcLeg {
  #bridge: WebSocket | null = null
  #tagged = false

  constructor(readonly rtc: VoiceRtc) {}

  /** The bot's leg is live: the mic can reach it, and it sends its video as H.264. */
  attach(bridge: WebSocket): void {
    this.#bridge = bridge
    if (bridge.readyState === bridge.OPEN) {
      bridge.send(JSON.stringify({ type: 'media', video: 'h264' }))
    }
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

  /** What the call socket carries of a bot frame: its control frames, never media. Untagged binary
   *  is PCM, from a bot that has not acked yet. */
  fromBot(data: RawData, isBinary: boolean): RawData | null {
    if (!isBinary) {
      const frame = smallFrame(data, isBinary)
      if (frame?.type === 'media') {
        this.#tagged = frame.video === 'h264'
        return null
      }
      return frame?.type === 'transcript' && this.rtc.sendCaption(String(data)) ? null : data
    }
    if (!this.rtc.connected) {
      return null
    }
    const bytes = data as Buffer
    const tag = this.#tagged ? bytes[0] : BRIDGE_TAG_PCM
    const body = this.#tagged ? bytes.subarray(1) : bytes
    if (tag === BRIDGE_TAG_PCM) {
      this.rtc.sendVoice(body)
    } else if (tag === BRIDGE_TAG_H264) {
      this.rtc.sendVideo(body)
    } else if (tag === BRIDGE_TAG_SCREEN) {
      this.rtc.sendScreen(body)
    }
    return null
  }
}

/** The call's WebRTC leg, its offer and ICE servers already on the call socket as
 *  {type:'rtc.offer',sdp,iceServers}; the browser answers with {type:'rtc.answer',sdp}. Rejects when
 *  this host cannot open one: the call then has no media. */
export async function openVoiceRtcLeg(
  browser: WebSocket,
  label: string,
  options: { screen: boolean }
): Promise<VoiceRtcLeg> {
  // Loaded on the first call: the runtime listener starts without werift.
  const { VoiceRtc, mintVoiceIceServers, voiceRtcConfigFromEnv } = await import('./voice-rtc')
  const config = voiceRtcConfigFromEnv()
  const iceServers = await mintVoiceIceServers(config)
  let leg: VoiceRtcLeg | null = null
  const rtc = new VoiceRtc(config, iceServers, options, {
    mic: (pcm) => leg?.mic(pcm),
    connected: (connected) => {
      console.warn(`[voice] ${label}: WebRTC ${connected ? 'connected' : 'lost'}`)
    },
    control: (text) => leg?.control(text)
  })
  leg = new VoiceRtcLeg(rtc)
  browser.once('close', () => rtc.close())
  browser.on('message', (data, isBinary) => {
    const frame = smallFrame(data, isBinary)
    if (frame?.type === 'rtc.answer' && typeof frame.sdp === 'string') {
      rtc.answer(frame.sdp).catch((error: unknown) => {
        console.warn(`[voice] ${label}: WebRTC answer refused: ${String(error)}`)
        browser.close(1011, 'WebRTC answer refused')
      })
    }
  })
  try {
    const sdp = await Promise.race([
      rtc.offer(),
      delay(OFFER_TIMEOUT_MS).then(() => {
        throw new Error(`no ICE candidates within ${OFFER_TIMEOUT_MS} ms`)
      })
    ])
    if (browser.readyState === browser.OPEN) {
      browser.send(JSON.stringify({ type: 'rtc.offer', sdp, iceServers }))
    }
    return leg
  } catch (error) {
    rtc.close()
    throw error
  }
}

function smallFrame(data: RawData, isBinary: boolean): Record<string, unknown> | null {
  return !isBinary && (data as Buffer).length <= SMALL_FRAME_BYTES ? parseBridgeFrame(data) : null
}

/** Control frames both ways over the call socket, media and the caller's screen control over the
 *  leg; either side closing or failing closes the other. */
export function pipeCall(browser: WebSocket, bridge: WebSocket, leg: VoiceRtcLeg): void {
  browser.on('message', (data, isBinary) => {
    const type = smallFrame(data, isBinary)?.type
    // Media and screen control come only over the leg, and the leg's own signaling stays here.
    if (
      !isBinary &&
      bridge.readyState === bridge.OPEN &&
      type !== 'control' &&
      type !== 'input' &&
      !(typeof type === 'string' && type.startsWith('rtc.'))
    ) {
      bridge.send(data, { binary: false })
    }
  })
  bridge.on('message', (data, isBinary) => {
    const out = leg.fromBot(data, isBinary)
    if (out !== null && browser.readyState === browser.OPEN) {
      browser.send(out, { binary: false })
    }
  })
  for (const [from, to] of [
    [browser, bridge],
    [bridge, browser]
  ]) {
    from.on('close', () => to.close(1000))
    from.on('error', () => to.terminate())
  }
  leg.attach(bridge)
}
