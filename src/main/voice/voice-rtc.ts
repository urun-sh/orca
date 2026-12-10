// A voice call's WebRTC leg: this host is the browser's one peer. The bot's voice goes out as Opus
// with in-band FEC, the avatar as H.264, the bot's shared screen (when the page asks) as a second
// H.264 track on stream 'screen', captions on a data channel; the caller's mic comes back as
// Opus and leaves as the bridge's PCM16 24 kHz, and on screen legs the caller's control of the bot's
// screen (control and input frames) comes back on a 'control' data channel. Signaling rides the call socket (no trickle: the offer
// waits for host candidates, all a tailnet needs).
import OpusScript from 'opusscript'
import {
  MediaStreamTrack,
  RTCPeerConnection,
  RTCRtpCodecParameters,
  type RTCDataChannel
} from 'werift'
import { H264Packetizer, OpusFramer, PCM_RATE } from './voice-rtp'

const OPUS_BITRATE = 32_000
// opus_defines.h: OPUS_SET_INBAND_FEC_REQUEST, OPUS_SET_PACKET_LOSS_PERC.
const OPUS_SET_INBAND_FEC = 4012
const OPUS_SET_PACKET_LOSS_PERC = 4014
const OPUS_EXPECTED_LOSS_PERCENT = 10
const PCM_FRAME_SAMPLES = PCM_RATE / 50
// Captions queue behind nothing else on their channel; past this the browser is not reading.
const CAPTIONS_BUFFER_MAX = 256 * 1024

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
}

/** ORCA_VOICE_ICE_HOSTS=100.64.0.1,… and ORCA_VOICE_UDP_PORTS=40000-40099. */
export function voiceRtcConfigFromEnv(env: NodeJS.ProcessEnv = process.env): VoiceRtcConfig {
  const iceHosts = (env.ORCA_VOICE_ICE_HOSTS ?? '')
    .split(',')
    .map((host) => host.trim())
    .filter(Boolean)
  const range = /^(\d+)-(\d+)$/.exec(env.ORCA_VOICE_UDP_PORTS ?? '')
  return range ? { iceHosts, udpPorts: [Number(range[1]), Number(range[2])] } : { iceHosts }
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
  // The bot's shared screen: its own stream, so the browser never holds it back to the avatar's voice.
  readonly #screen: { track: MediaStreamTrack; packetizer: H264Packetizer } | null
  #connected = false
  #takesVideo = false
  #closed = false
  // When the first candidate of each type came in, for the call's timing log.
  readonly firstCandidateAt = new Map<string, number>()

  constructor(
    config: VoiceRtcConfig,
    options: { screen: boolean },
    private readonly events: {
      /** The caller's mic, decoded. */
      mic: (pcm: Buffer) => void
      /** Media flows (true) or stopped flowing (false); the call socket carries it meanwhile. */
      connected: (connected: boolean) => void
      /** A text frame the caller sent on the 'control' channel: taking the bot's shared screen and
       *  driving it (screen legs only). */
      control: (text: string) => void
    }
  ) {
    this.#pc = new RTCPeerConnection({
      codecs: CODECS,
      iceUseIpv6: false,
      // Host candidates only: the browser reaches this host directly (tailnet or LAN), never through NAT.
      iceServers: [],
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
    this.#pc.onIceCandidate.subscribe((candidate) => {
      const type = candidate && / typ (\w+)/.exec(candidate.candidate)?.[1]
      if (type && !this.firstCandidateAt.has(type)) {
        this.firstCandidateAt.set(type, Date.now())
      }
    })
  }

  get connected(): boolean {
    return this.#connected
  }

  /** The answer kept every video (avatar and screen): a browser without H.264 rejects them and
   *  gets JPEG on the socket. */
  get takesVideo(): boolean {
    return this.#takesVideo
  }

  /** The offer, once every host candidate is in it. */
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

  async answer(sdp: string): Promise<void> {
    await this.#pc.setRemoteDescription({ type: 'answer', sdp })
    const videos = sdp.split(/^(?=m=)/m).filter((section) => section.startsWith('m=video'))
    this.#takesVideo =
      videos.length > 0 &&
      videos.every((video) => !video.startsWith('m=video 0 ') && !/^a=inactive/m.test(video))
  }

  /** The bot's PCM16 24 kHz voice. */
  sendVoice(pcm: Buffer): void {
    for (const packet of this.#framer.push(pcm)) {
      this.#voice.writeRtp(packet)
    }
  }

  /** One Annex-B H.264 access unit of the avatar. */
  sendVideo(accessUnit: Buffer): void {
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
    void this.#pc.close().catch(() => {})
    this.#encoder.delete()
    this.#decoder.delete()
  }
}
