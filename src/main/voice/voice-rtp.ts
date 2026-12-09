// RTP framing for a voice call's WebRTC leg: the bot's PCM16 24 kHz voice cut into 20 ms Opus
// packets, and the avatar's H.264 access units split into RTP payloads (RFC 6184).
import { RtpHeader, RtpPacket } from 'werift'

export const PCM_RATE = 24_000
// 20 ms of PCM16 mono at 24 kHz.
export const PCM_FRAME_BYTES = (PCM_RATE / 50) * 2
// Opus RTP always counts at 48 kHz, whatever the encoder's input rate.
const OPUS_TICKS_PER_FRAME = 960
const OPUS_TICKS_PER_MS = 48
const H264_TICKS_PER_MS = 90
// Leaves room for SRTP and the tailnet's WireGuard overhead under a 1280-byte path MTU.
export const RTP_PAYLOAD_MAX = 1100

/** Cuts a PCM stream that arrives in arbitrary chunks into 20 ms frames and stamps each frame's
 *  packet. Media time runs ahead of the wall clock through a burst, and jumps to it after a gap, so
 *  the browser's jitter buffer never mistakes a pause for a late burst. */
export class OpusFramer {
  #pending: Buffer = Buffer.alloc(0)
  #seq = 0
  #nextTicks = 0
  #startedAt: number | null = null

  constructor(
    private readonly encode: (frame: Buffer) => Buffer,
    private readonly now: () => number = Date.now
  ) {}

  push(pcm: Buffer): RtpPacket[] {
    this.#pending = this.#pending.length ? Buffer.concat([this.#pending, pcm]) : pcm
    const packets: RtpPacket[] = []
    while (this.#pending.length >= PCM_FRAME_BYTES) {
      const frame = this.#pending.subarray(0, PCM_FRAME_BYTES)
      this.#pending = this.#pending.subarray(PCM_FRAME_BYTES)
      const now = this.now()
      this.#startedAt ??= now
      const wallTicks = (now - this.#startedAt) * OPUS_TICKS_PER_MS
      const resumed = this.#seq === 0 || wallTicks > this.#nextTicks + OPUS_TICKS_PER_FRAME
      const ticks = Math.max(this.#nextTicks, Math.floor(wallTicks))
      this.#nextTicks = ticks + OPUS_TICKS_PER_FRAME
      packets.push(
        new RtpPacket(
          new RtpHeader({
            payloadType: 111,
            sequenceNumber: this.#seq++ & 0xffff,
            timestamp: ticks >>> 0,
            // RFC 3551: the first packet of a talkspurt.
            marker: resumed
          }),
          this.encode(Buffer.from(frame))
        )
      )
    }
    return packets
  }
}

/** NAL units of an Annex-B access unit, start codes removed. */
export function annexBNalUnits(accessUnit: Buffer): Buffer[] {
  const units: Buffer[] = []
  let start = -1
  for (let i = 0; i + 2 < accessUnit.length; i++) {
    if (accessUnit[i] !== 0 || accessUnit[i + 1] !== 0 || accessUnit[i + 2] !== 1) {
      continue
    }
    if (start >= 0) {
      // A four-byte start code leaves its leading zero on the unit before it.
      units.push(accessUnit.subarray(start, accessUnit[i - 1] === 0 ? i - 1 : i))
    }
    start = i + 3
    i += 2
  }
  if (start >= 0 && start < accessUnit.length) {
    units.push(accessUnit.subarray(start))
  }
  return units.filter((unit) => unit.length > 0)
}

/** RTP payloads for one NAL unit: the unit itself when it fits, else FU-A fragments. */
export function h264Payloads(nal: Buffer, max = RTP_PAYLOAD_MAX): Buffer[] {
  if (nal.length <= max) {
    return [nal]
  }
  const indicator = (nal[0] & 0xe0) | 28
  const type = nal[0] & 0x1f
  const body = nal.subarray(1)
  const payloads: Buffer[] = []
  for (let offset = 0; offset < body.length; offset += max - 2) {
    const chunk = body.subarray(offset, offset + max - 2)
    const first = offset === 0
    const last = offset + chunk.length >= body.length
    const header = Buffer.from([indicator, (first ? 0x80 : 0) | (last ? 0x40 : 0) | type])
    payloads.push(Buffer.concat([header, chunk]))
  }
  return payloads
}

/** Packets for one access unit, stamped by arrival on the 90 kHz clock; the last carries the marker. */
export class H264Packetizer {
  #seq = 0
  #startedAt: number | null = null

  constructor(private readonly now: () => number = Date.now) {}

  push(accessUnit: Buffer): RtpPacket[] {
    const now = this.now()
    this.#startedAt ??= now
    const timestamp = Math.floor((now - this.#startedAt) * H264_TICKS_PER_MS) >>> 0
    const payloads = annexBNalUnits(accessUnit).flatMap((nal) => h264Payloads(nal))
    return payloads.map(
      (payload, index) =>
        new RtpPacket(
          new RtpHeader({
            payloadType: 102,
            sequenceNumber: this.#seq++ & 0xffff,
            timestamp,
            marker: index === payloads.length - 1
          }),
          payload
        )
    )
  }
}
