// How a live call's media crosses this host: only over the browser's WebRTC leg. The bot's voice,
// captions, avatar video and shared screen go out on the leg, and the caller's mic, camera and
// screen control (control and input frames) come back from it; the call socket carries signaling,
// the bot's control frames, and captions the data channel cannot take, never media. This host asks
// the bot {type:'media',video:'h264',camera:'h264'}, and the bot acks what it takes. After any ack
// its binary frames carry a tag byte: 0 PCM, 1 an avatar access unit, 2 a shared-screen access
// unit. With camera, this host sends {type:'media-tags'} and from then on tags its own binary
// frames: 0 the mic's PCM, 4 a camera access unit.
import { setTimeout as delay } from 'node:timers/promises'
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceRtc } from './voice-rtc'

const BRIDGE_TAG_PCM = 0
const BRIDGE_TAG_H264 = 1
const BRIDGE_TAG_SCREEN = 2
const BRIDGE_TAG_CAMERA = 4
const TAG_PCM = Buffer.of(BRIDGE_TAG_PCM)
const TAG_CAMERA = Buffer.of(BRIDGE_TAG_CAMERA)
// Signaling and caption frames are small; anything bigger (a video frame) is neither.
const SMALL_FRAME_BYTES = 16 * 1024
// Host candidates and the TURN allocation settle in well under a second; the call must not wait on
// a leg that never offers.
const OFFER_TIMEOUT_MS = 5_000

export class VoiceRtcLeg {
  #bridge: WebSocket | null = null
  #tagged = false
  // The bot takes the camera, so this host's binary frames to it are tagged too.
  #tagsOut = false

  constructor(readonly rtc: VoiceRtc) {}

  /** The bot's leg is live: the mic and camera can reach it, and it sends its video as H.264. */
  attach(bridge: WebSocket): void {
    this.#bridge = bridge
    if (bridge.readyState === bridge.OPEN) {
      bridge.send(JSON.stringify({ type: 'media', video: 'h264', camera: 'h264' }))
    }
  }

  mic(pcm: Buffer): void {
    const bridge = this.#bridge
    if (bridge && bridge.readyState === bridge.OPEN) {
      bridge.send(this.#tagsOut ? Buffer.concat([TAG_PCM, pcm]) : pcm)
    }
  }

  /** One access unit of the caller's camera; dropped for a bot that does not take it. */
  camera(accessUnit: Buffer): void {
    const bridge = this.#bridge
    if (this.#tagsOut && bridge && bridge.readyState === bridge.OPEN) {
      bridge.send(Buffer.concat([TAG_CAMERA, accessUnit]))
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
        const bridge = this.#bridge
        if (
          frame.camera === 'h264' &&
          !this.#tagsOut &&
          bridge &&
          bridge.readyState === bridge.OPEN
        ) {
          bridge.send(JSON.stringify({ type: 'media-tags' }))
          this.#tagsOut = true
        }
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

/** The call's WebRTC leg, its offer, ICE servers and camera transceiver's mid already on the call
 *  socket as {type:'rtc.offer',sdp,iceServers,camera}; the browser answers with
 *  {type:'rtc.answer',sdp}. A page whose media path drops sends {type:'rtc.restart'}, answers the
 *  {type:'rtc.offer',sdp,restart:true} that comes back and adds the TURN relays that follow as
 *  {type:'rtc.candidate',candidate}; a page leaving the call sends {type:'rtc.report',reason,stats},
 *  which is logged. Rejects when this host cannot open one: the call then has no media. */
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
    control: (text) => leg?.control(text),
    camera: (accessUnit) => leg?.camera(accessUnit),
    candidate: (candidate) => {
      if (browser.readyState === browser.OPEN) {
        browser.send(JSON.stringify({ type: 'rtc.candidate', candidate }))
      }
    }
  })
  leg = new VoiceRtcLeg(rtc)
  browser.once('close', () => rtc.close())
  // From a restart's ask until its answer: an ask meanwhile would replace the offer the page answers.
  let restarting = false
  browser.on('message', (data, isBinary) => {
    const frame = smallFrame(data, isBinary)
    if (frame?.type === 'rtc.answer' && typeof frame.sdp === 'string') {
      rtc
        .answer(frame.sdp)
        .then((applied) => {
          if (!applied) {
            console.warn(`[voice] ${label}: WebRTC answer ignored: no offer waits on it`)
          }
        })
        .catch((error: unknown) => {
          console.warn(`[voice] ${label}: WebRTC answer refused: ${String(error)}`)
          browser.close(1011, 'WebRTC answer refused')
        })
        .finally(() => {
          restarting = false
        })
    } else if (frame?.type === 'rtc.restart' && !restarting) {
      // The page lost its media path but kept the socket: fresh candidates, same call.
      restarting = true
      console.warn(`[voice] ${label}: WebRTC ICE restart asked`)
      rtc
        .restartIce()
        .then((sdp) => {
          if (browser.readyState === browser.OPEN) {
            browser.send(JSON.stringify({ type: 'rtc.offer', sdp, restart: true }))
          }
        })
        .catch((error: unknown) => {
          restarting = false
          console.warn(`[voice] ${label}: WebRTC ICE restart failed: ${String(error)}`)
        })
    } else if (frame?.type === 'rtc.report') {
      console.warn(
        `[voice] ${label}: page left the call (${String(frame.reason)}): ${JSON.stringify(frame.stats ?? null)}`
      )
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
      browser.send(JSON.stringify({ type: 'rtc.offer', sdp, iceServers, camera: rtc.cameraMid }))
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
    // Only small control frames pass: media (a camera still from an older page included) and screen
    // control come only over the leg, and the leg's own signaling stays here.
    if (
      typeof type === 'string' &&
      bridge.readyState === bridge.OPEN &&
      type !== 'video' &&
      type !== 'control' &&
      type !== 'input' &&
      !type.startsWith('rtc.')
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
