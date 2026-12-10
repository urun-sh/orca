// A voice call's WebRTC leg: this host is the browser's one peer, and the only path the call's
// media takes. The bot's voice goes out as Opus with in-band FEC, the avatar as H.264, the bot's
// shared screen (when the page asks) as a second H.264 track on stream 'screen', captions on a
// data channel; the caller's mic comes back as Opus and leaves as the bridge's PCM16 24 kHz, the
// caller's camera comes back as H.264 on a receive-only transceiver of its own (its mid rides the
// offer frame), and on screen legs the caller's control of the bot's screen (control and input
// frames) comes back on a 'control' data channel. Signaling rides the call socket (no trickle: the
// offer waits for host and TURN relay candidates).
import { readFile } from 'node:fs/promises'
import OpusScript from 'opusscript'
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCDataChannel,
  type RTCRtpTransceiver
} from 'werift'
import { H264Depacketizer, H264Hold, H264Packetizer, OpusFramer, PCM_RATE } from './voice-rtp'

const OPUS_BITRATE = 32_000
// opus_defines.h: OPUS_SET_INBAND_FEC_REQUEST, OPUS_SET_PACKET_LOSS_PERC.
const OPUS_SET_INBAND_FEC = 4012
const OPUS_SET_PACKET_LOSS_PERC = 4014
const OPUS_EXPECTED_LOSS_PERCENT = 10
const PCM_FRAME_SAMPLES = PCM_RATE / 50
// Captions queue behind nothing else on their channel; past this the browser is not reading.
const CAPTIONS_BUFFER_MAX = 256 * 1024
// While the camera has no keyframe to start from, the sender is asked for one at most this often.
const CAMERA_KEYFRAME_ASK_MS = 1_000
// The avatar runs at 24 fps: a frame this late is a stall, held by repeating the last picture at
// about half its rate (the browser counts a freeze from about 150 ms past the usual interval), for
// at most VIDEO_HOLD_MAX_MS (past that the avatar is off, and the picture may stop).
const VIDEO_HOLD_AFTER_MS = 100
const VIDEO_HOLD_EVERY_MS = 80
const VIDEO_HOLD_MAX_MS = 3_000

const CODECS = {
  audio: [
    new RTCRtpCodecParameters({
      mimeType: 'audio/opus',
      clockRate: 48_000,
      channels: 2,
      payloadType: 111,
      parameters: 'minptime=10;useinbandfec=1'
    })
  ],
  video: [
    new RTCRtpCodecParameters({
      mimeType: 'video/H264',
      clockRate: 90_000,
      payloadType: 102,
      rtcpFeedback: [{ type: 'nack' }, { type: 'nack', parameter: 'pli' }],
      parameters: 'profile-level-id=42e01f;packetization-mode=1;level-asymmetry-allowed=1'
    })
  ]
}

export type VoiceRtcConfig = {
  /** Addresses the browser can reach this host on, beyond its own interfaces (a pod's tailnet IP). */
  iceHosts: string[]
  /** UDP ports to listen on, for a host whose ingress opens only a range. */
  udpPorts?: [number, number]
  /** A Cloudflare Realtime TURN key's directory (files key_id, api_token); unset for direct only. */
  turnDir?: string
}

/** One RTCIceServer as the browser takes it. */
export type VoiceIceServer = { urls: string[]; username?: string; credential?: string }

const TURN_API = 'https://rtc.live.cloudflare.com/v1/turn/keys'
// Outlives any call; a credential only admits new allocations until it expires.
const TURN_TTL_S = 24 * 60 * 60
const TURN_MINT_TIMEOUT_MS = 3_000

/** ORCA_VOICE_ICE_HOSTS=100.64.0.1,…, ORCA_VOICE_UDP_PORTS=40000-40099, ORCA_VOICE_TURN_DIR=/etc/orca/turn. */
export function voiceRtcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VoiceRtcConfig {
  const iceHosts = (env.ORCA_VOICE_ICE_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)
  const range = /^(\d+)-(\d+)$/.exec(env.ORCA_VOICE_UDP_PORTS ?? '')
  return {
    iceHosts,
    ...(range ? { udpPorts: [Number(range[1]), Number(range[2])] as [number, number] } : {}),
    ...(env.ORCA_VOICE_TURN_DIR ? { turnDir: env.ORCA_VOICE_TURN_DIR } : {})
  }
}

/** A call's own short-lived TURN credentials, minted from the key in `turnDir` (read per call, so a
 *  rotated key needs no restart); none without a key. */
export async function mintVoiceIceServers(config: VoiceRtcConfig): Promise<VoiceIceServer[]> {
  if (!config.turnDir) {
    return []
  }
  const [keyId, apiToken] = await Promise.all(
    ['key_id', 'api_token'].map(async (name) =>
      (await readFile(`${config.turnDir}/${name}`, 'utf8')).trim()
    )
  )
  const response = await fetch(`${TURN_API}/${keyId}/credentials/generate-ice-servers`, {
    method: 'POST',
    headers: { authorization: `Bearer ${apiToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ttl: TURN_TTL_S }),
    signal: AbortSignal.timeout(TURN_MINT_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`TURN credentials refused: HTTP ${response.status}`)
  }
  const { iceServers } = (await response.json()) as { iceServers?: VoiceIceServer[] }
  if (!iceServers?.some((server) => server.urls.some((url) => url.startsWith('turn')))) {
    throw new Error('TURN credentials came back without a TURN server')
  }
  return iceServers
}

/** werift takes one TURN server, as `turn:host:port` over UDP: this host's egress carries UDP. */
function weriftTurn(
  iceServers: VoiceIceServer[]
): { urls: string; username?: string; credential?: string }[] {
  for (const server of iceServers) {
    const url = server.urls.find((candidate) => /^turn:[^?]+\?transport=udp$/.test(candidate))
    if (url) {
      return [{ urls: url.split('?')[0], username: server.username, credential: server.credential }]
    }
  }
  return []
}

export class VoiceRtc {
  readonly #pc: RTCPeerConnection
  readonly #voice = new MediaStreamTrack({ kind: 'audio' })
  readonly #video = new MediaStreamTrack({ kind: 'video' })
  readonly #captions: RTCDataChannel
  readonly #encoder = new OpusScript(PCM_RATE, 1, OpusScript.Application.VOIP, { wasm: false })
  readonly #decoder = new OpusScript(PCM_RATE, 1, OpusScript.Application.VOIP, { wasm: false })
  readonly #framer: OpusFramer
  readonly #packetizer = new H264Packetizer()
  readonly #hold = new H264Hold()
  #videoAt = 0
  #holdTimer: NodeJS.Timeout | undefined
  // The bot's shared screen: its own stream, so the browser never holds it back to the avatar's voice.
  readonly #screen: { track: MediaStreamTrack; packetizer: H264Packetizer } | null
  readonly #camera: RTCRtpTransceiver
  #connected = false
  #closed = false
  #restarted = false

  constructor(
    config: VoiceRtcConfig,
    iceServers: VoiceIceServer[],
    options: { screen: boolean },
    private readonly events: {
      /** The caller's mic, decoded. */
      mic: (pcm: Buffer) => void
      /** Media flows (true) or stopped flowing (false). */
      connected: (connected: boolean) => void
      /** A text frame the caller sent on the 'control' channel: taking the bot's shared screen and
       *  driving it (screen legs only). */
      control: (text: string) => void
      /** One Annex-B H.264 access unit of the caller's camera, the first a keyframe. */
      camera: (accessUnit: Buffer) => void
      /** A candidate an ICE restart gathered after its answer: werift leaves TURN relays out of a
       *  restart offer and trickles them once the answer commits it. */
      candidate: (candidate: { candidate: string; sdpMid?: string; sdpMLineIndex?: number }) => void
    }
  ) {
    this.#pc = new RTCPeerConnection({
      codecs: CODECS,
      iceUseIpv6: false,
      // Host candidates for a browser that reaches this host directly, a TURN relay for any other.
      iceServers: weriftTurn(iceServers),
      iceUseDefaultStunServer: false,
      // One transport, so a call takes one UDP port per host address.
      bundlePolicy: 'max-bundle',
      iceAdditionalHostAddresses: config.iceHosts,
      icePortRange: config.udpPorts
    })
    this.#encoder.setBitrate(OPUS_BITRATE)
    this.#encoder.encoderCTL(OPUS_SET_INBAND_FEC, 1)
    this.#encoder.encoderCTL(OPUS_SET_PACKET_LOSS_PERC, OPUS_EXPECTED_LOSS_PERCENT)
    this.#framer = new OpusFramer((frame) => this.#encoder.encode(frame, PCM_FRAME_SAMPLES))
    // One stream id, so the browser lip-syncs the avatar's voice and video.
    this.#pc.addTransceiver(this.#voice, { direction: 'sendrecv' }).sender.streamId = 'bot'
    this.#pc.addTransceiver(this.#video, { direction: 'sendonly' }).sender.streamId = 'bot'
    this.#screen = options.screen
      ? { track: new MediaStreamTrack({ kind: 'video' }), packetizer: new H264Packetizer() }
      : null
    if (this.#screen) {
      this.#pc.addTransceiver(this.#screen.track, { direction: 'sendonly' }).sender.streamId =
        'screen'
    }
    this.#captions = this.#pc.createDataChannel('captions', { ordered: true })
    if (options.screen) {
      this.#pc.createDataChannel('control', { ordered: true }).onMessage.subscribe((data) => {
        if (!this.#closed && typeof data === 'string') {
          this.events.control(data)
        }
      })
    }
    this.#camera = this.#pc.addTransceiver('video', { direction: 'recvonly' })
    this.#camera.onTrack.subscribe((track) => {
      const depacketizer = new H264Depacketizer()
      let askedAt = 0
      track.onReceiveRtp.subscribe((rtp) => {
        if (this.#closed) {
          return
        }
        const accessUnit = depacketizer.push(rtp)
        if (accessUnit) {
          this.events.camera(accessUnit)
        } else if (
          depacketizer.needKeyframe &&
          track.ssrc !== undefined &&
          Date.now() - askedAt > CAMERA_KEYFRAME_ASK_MS
        ) {
          askedAt = Date.now()
          void this.#camera.receiver.sendRtcpPLI(track.ssrc).catch(() => {})
        }
      })
    })
    this.#pc.onTrack.subscribe((track) => {
      if (track.kind !== 'audio') {
        return
      }
      track.onReceiveRtp.subscribe((rtp) => {
        if (this.#closed) {
          return
        }
        try {
          this.events.mic(this.#decoder.decode(rtp.payload))
        } catch {
          // A corrupt packet is a 20 ms gap.
        }
      })
    })
    this.#pc.connectionStateChange.subscribe((state) => {
      const connected = state === 'connected'
      if (connected !== this.#connected && !this.#closed) {
        this.#connected = connected
        this.events.connected(connected)
      }
    })
    // Only the ones after a restart's answer: the offer already carries the rest.
    this.#pc.onIceCandidate.subscribe((candidate) => {
      if (candidate && this.#restarted && this.#pc.signalingState === 'stable' && !this.#closed) {
        const { sdpMid, sdpMLineIndex } = candidate
        this.events.candidate({ candidate: candidate.candidate, sdpMid, sdpMLineIndex })
      }
    })
  }

  get connected(): boolean {
    return this.#connected
  }

  /** The camera transceiver's mid, once the offer is made: the page sends its camera there. */
  get cameraMid(): string | null {
    return this.#camera.mid
  }

  /** The offer, once every host and relay candidate is in it. */
  async offer(): Promise<string> {
    await this.#pc.setLocalDescription(await this.#pc.createOffer())
    if (this.#pc.iceGatheringState !== 'complete') {
      const { promise, resolve } = Promise.withResolvers<void>()
      const { unSubscribe } = this.#pc.iceGatheringStateChange.subscribe((state) => {
        if (state === 'complete') {
          unSubscribe()
          resolve()
        }
      })
      await promise
    }
    return this.#pc.localDescription?.sdp ?? ''
  }

  /** A new offer with fresh ICE credentials and candidates, for a page whose path dropped: the
   *  tracks and data channels carry on once it answers. */
  restartIce(): Promise<string> {
    this.#restarted = true
    this.#pc.restartIce()
    return this.offer()
  }

  /** False for an answer no offer waits on: a restart's, its offer already answered. */
  async answer(sdp: string): Promise<boolean> {
    if (this.#pc.signalingState !== 'have-local-offer') {
      return false
    }
    await this.#pc.setRemoteDescription({ type: 'answer', sdp })
    return true
  }

  /** The bot's PCM16 24 kHz voice. */
  sendVoice(pcm: Buffer): void {
    for (const packet of this.#framer.push(pcm)) {
      this.#voice.writeRtp(packet)
    }
  }

  /** One Annex-B H.264 access unit of the avatar. */
  sendVideo(accessUnit: Buffer): void {
    this.#writeVideo(this.#hold.pass(accessUnit))
    this.#videoAt = Date.now()
    clearTimeout(this.#holdTimer)
    this.#holdTimer = setTimeout(() => this.#holdVideo(), VIDEO_HOLD_AFTER_MS)
  }

  /** While the avatar's source stalls (LTX between clips, a retransmission upstream), its last
   *  picture goes on repeating, so the browser plays a steady stream instead of freezing. */
  #holdVideo(): void {
    if (this.#closed || Date.now() - this.#videoAt > VIDEO_HOLD_MAX_MS) {
      return
    }
    const frame = this.#hold.frame()
    if (!frame) {
      return
    }
    this.#writeVideo(frame)
    this.#holdTimer = setTimeout(() => this.#holdVideo(), VIDEO_HOLD_EVERY_MS)
  }

  #writeVideo(accessUnit: Buffer): void {
    for (const packet of this.#packetizer.push(accessUnit)) {
      this.#video.writeRtp(packet)
    }
  }

  /** One Annex-B H.264 access unit of the bot's shared screen; dropped on a leg without it. */
  sendScreen(accessUnit: Buffer): void {
    if (!this.#screen) {
      return
    }
    for (const packet of this.#screen.packetizer.push(accessUnit)) {
      this.#screen.track.writeRtp(packet)
    }
  }

  /** False when the channel cannot take it, so the call socket carries it instead. */
  sendCaption(text: string): boolean {
    if (
      this.#captions.readyState !== 'open' ||
      this.#captions.bufferedAmount > CAPTIONS_BUFFER_MAX
    ) {
      return false
    }
    this.#captions.send(text)
    return true
  }

  close(): void {
    if (this.#closed) {
      return
    }
    this.#closed = true
    this.#connected = false
    clearTimeout(this.#holdTimer)
    void this.#pc.close().catch(() => {})
    this.#encoder.delete()
    this.#decoder.delete()
  }
}
