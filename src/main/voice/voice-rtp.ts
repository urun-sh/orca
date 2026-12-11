// RTP framing for a voice call's WebRTC leg: the bot's PCM16 24 kHz voice cut into 20 ms Opus
// packets, the avatar's and screen's H.264 access units split into RTP payloads (RFC 6184), frames
// that hold the avatar's last picture while its source stalls, and the caller's camera put back
// together into access units.
import { H264RtpPayload, RtpHeader, RtpPacket } from 'werift'

export const PCM_RATE = 24_000
// 20 ms of PCM16 mono at 24 kHz.
export const PCM_FRAME_BYTES = (PCM_RATE / 50) * 2
// Opus RTP always counts at 48 kHz, whatever the encoder's input rate.
const OPUS_TICKS_PER_FRAME = 960
const OPUS_TICKS_PER_MS = 48
const H264_TICKS_PER_MS = 90
const NAL_SLICE = 1
const NAL_IDR = 5
const NAL_SPS = 7
const NAL_PPS = 8
const SLICE_TYPE_P = 5
// Profiles whose SPS carries chroma format, bit depths and scaling matrices (H.264 7.3.2.1.1).
const HIGH_PROFILES = new Set([44, 83, 86, 100, 110, 118, 122, 128, 134, 135, 138, 139, 244])
const SLICE_HEADER_BYTES = 64
const START_CODE = Buffer.of(0, 0, 0, 1)
// nal_ref_idc 1, a coded slice that is not IDR.
const NAL_REFERENCE_SLICE = 0x20 | NAL_SLICE
// MaxDpbMbs by level_idc (H.264 table A-1).
const MAX_DPB_MBS = new Map([
  [10, 396],
  [11, 900],
  [12, 2376],
  [13, 2376],
  [20, 2376],
  [21, 4752],
  [22, 8100],
  [30, 8100],
  [31, 18000],
  [32, 20480],
  [40, 32768],
  [41, 32768],
  [42, 34816],
  [50, 110400],
  [51, 184320],
  [52, 184320]
])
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

type Sps = { log2MaxFrameNum: number; mbs: number; maxRefs: number }
type Pps = {
  id: number
  sps: Sps
  activeRefs: number
  deblockingControl: boolean
  redundantPicCnt: boolean
}
type SliceHeader = {
  pps: Pps
  frameNum: number
  frameNumAt: number
  activeRefs: number
  /** Where ref_pic_list_modification_flag_l0 sits; adaptive_ref_pic_marking_mode_flag follows. */
  listAt: number
  /** A P slice of a reference picture with neither list modification nor marking operations. */
  plain: boolean
}
type Picture = { frameNum: number; targets: number[] | null } | null

/** Keeps a stream going while its source stalls: `frame()` is a copy of the last picture, one P
 *  slice whose macroblocks are all skipped. Every copy is a reference picture numbered next after
 *  the one before it, as H.264 requires of a stream ordered by frame_num, and `pass` hides the
 *  copies from the source's own pictures:
 *  - the SPS gets one more reference frame, so the first copy pushes none of the source's
 *    references the source still uses out of the decoder;
 *  - each copy after the first, and the source's first picture after them, drop the copy before
 *    them; that picture also lists its references in the order the source made it with;
 *  - the source's pictures after copies are renumbered by them until the next IDR.
 *  The source's pictures decode as without the copies. Written only for what LTX sends (CAVLC,
 *  frames only, picture order from frame_num, P slices of reference pictures in sliding-window
 *  order, no weighted prediction or slice groups); `frame()` is null for anything else, or before
 *  a keyframe. */
export class H264Hold {
  readonly #sps = new Map<number, Sps>()
  readonly #pps = new Map<number, Pps>()
  #last: { pps: Pps; frameNum: number } | null = null
  #added = 0
  // frame_num of the source's reference pictures the decoder holds, oldest first.
  #refs: number[] = []
  #holding = false

  /** One access unit of the source, as it goes out after the copies. */
  pass(accessUnit: Buffer): Buffer {
    let changed = false
    let picture: Picture | undefined
    const out = annexBNalUnits(accessUnit).map((nal) => {
      const type = nal[0] & 0x1f
      let passed = nal
      if (type === NAL_SPS) {
        passed = this.#passSps(nal)
      } else if (type === NAL_PPS) {
        this.#readPps(new BitReader(unescapeRbsp(nal.subarray(1, SLICE_HEADER_BYTES))))
      } else if (type === NAL_SLICE || type === NAL_IDR) {
        const header = this.#readSlice(nal, type === NAL_IDR)
        picture ??= this.#picture(header, type === NAL_IDR)
        passed = header && picture ? rewriteSlice(nal, header, picture) : nal
      }
      changed ||= passed !== nal
      return passed
    })
    return changed ? Buffer.concat(out.flatMap((nal) => [START_CODE, nal])) : accessUnit
  }

  frame(): Buffer | null {
    const last = this.#last
    if (!last) {
      return null
    }
    const { pps } = last
    const maxFrameNum = 1 << pps.sps.log2MaxFrameNum
    const frameNum = (last.frameNum + 1) % maxFrameNum
    // frame_num may not come round to a reference the source still holds, nor leave the source's
    // next pictures no room before it does.
    const sinceOldest = (frameNum - (this.#refs[0] ?? frameNum) + maxFrameNum) % maxFrameNum
    if (sinceOldest >= maxFrameNum - pps.sps.maxRefs) {
      return null
    }
    const bits = new BitWriter()
    bits.ue(0)
    bits.ue(SLICE_TYPE_P)
    bits.ue(pps.id)
    bits.u(frameNum, pps.sps.log2MaxFrameNum)
    if (pps.redundantPicCnt) {
      bits.ue(0)
    }
    // num_ref_idx_active_override_flag with num_ref_idx_l0_active_minus1 0: a skipped macroblock
    // takes the first reference alone; ref_pic_list_modification_flag_l0
    bits.u(1, 1)
    bits.ue(0)
    bits.u(0, 1)
    if (this.#holding) {
      dropPictureBefore(bits)
    } else {
      // Sliding window: the oldest reference goes when the decoder is full.
      bits.u(0, 1)
      if (this.#refs.length >= pps.sps.maxRefs) {
        this.#refs.shift()
      }
    }
    // slice_qp_delta, se(0)
    bits.ue(0)
    if (pps.deblockingControl) {
      // disable_deblocking_filter_idc: nothing moved, nothing to filter
      bits.ue(1)
    }
    bits.ue(pps.sps.mbs)
    this.#last = { pps, frameNum }
    this.#added++
    this.#holding = true
    return Buffer.concat([START_CODE, Buffer.of(NAL_REFERENCE_SLICE), escapeRbsp(bits.rbsp())])
  }

  /** How the source's picture goes out, from its first slice; null to pass it as it is. */
  #picture(header: SliceHeader | null, idr: boolean): Picture {
    if (idr) {
      this.#added = 0
      this.#refs = []
      this.#holding = false
    }
    if (!header || (!idr && (!header.plain || !this.#last))) {
      // Not written for, or after a picture that was not: the source passes as it is until an IDR.
      this.#last = null
      this.#holding = false
      return null
    }
    const { pps } = header
    const maxFrameNum = 1 << pps.sps.log2MaxFrameNum
    const frameNum = idr ? header.frameNum : (header.frameNum + this.#added) % maxFrameNum
    let targets: number[] | null = null
    if (this.#holding) {
      // The references the source made this picture with, in their default order (highest
      // PicNum first), which the copy since would otherwise lead.
      targets = this.#refs
        .map((ref) => (ref > frameNum ? ref - maxFrameNum : ref))
        .sort((a, b) => b - a)
        .slice(0, header.activeRefs)
      this.#holding = false
    } else if (this.#refs.length >= pps.sps.maxRefs) {
      this.#refs.shift()
    }
    this.#refs.push(frameNum)
    this.#last = { pps, frameNum }
    return { frameNum, targets }
  }

  #readSlice(nal: Buffer, idr: boolean): SliceHeader | null {
    const bits = new BitReader(unescapeRbsp(nal.subarray(1, SLICE_HEADER_BYTES)))
    bits.ue()
    const sliceType = bits.ue() % 5
    const pps = this.#pps.get(bits.ue())
    if (!pps) {
      return null
    }
    const frameNumAt = bits.position
    const frameNum = bits.u(pps.sps.log2MaxFrameNum)
    if (idr || sliceType !== 0 || (nal[0] & 0x60) === 0) {
      return { pps, frameNum, frameNumAt, activeRefs: 0, listAt: 0, plain: false }
    }
    if (pps.redundantPicCnt) {
      bits.ue()
    }
    const activeRefs = bits.u(1) === 1 ? bits.ue() + 1 : pps.activeRefs
    const listAt = bits.position
    // Neither ref_pic_list_modification_flag_l0 nor adaptive_ref_pic_marking_mode_flag set.
    const plain = bits.u(2) === 0
    return { pps, frameNum, frameNumAt, activeRefs, listAt, plain }
  }

  /** The SPS with room for one more reference frame, when the level allows it. */
  #passSps(nal: Buffer): Buffer {
    const rbsp = unescapeRbsp(nal.subarray(1))
    const bits = new BitReader(rbsp)
    const profile = bits.u(8)
    bits.u(8)
    const level = bits.u(8)
    const id = bits.ue()
    this.#sps.delete(id)
    if (HIGH_PROFILES.has(profile)) {
      // Any but 4:2:0 8-bit without scaling matrices: not written for.
      const plain = bits.ue() === 1 && bits.ue() === 0 && bits.ue() === 0 && bits.u(2) === 0
      if (!plain) {
        return nal
      }
    }
    const log2MaxFrameNum = bits.ue() + 4
    if (bits.ue() !== 2) {
      return nal
    }
    const refsAt = bits.position
    const refs = bits.ue()
    const gaps = bits.u(1)
    const mbs = (bits.ue() + 1) * (bits.ue() + 1)
    const frameMbsOnly = bits.u(1)
    bits.u(1)
    if (bits.u(1) === 1) {
      bits.ue()
      bits.ue()
      bits.ue()
      bits.ue()
    }
    const maxRefs = refs + 1
    const dpbFrames = Math.min(Math.floor((MAX_DPB_MBS.get(level) ?? 0) / mbs), 16)
    if (
      gaps ||
      !frameMbsOnly ||
      !vuiLeavesDpbFree(bits) ||
      maxRefs > dpbFrames ||
      expGolombLength(maxRefs) !== expGolombLength(refs)
    ) {
      return nal
    }
    writeBits(rbsp, refsAt, maxRefs + 1, expGolombLength(maxRefs))
    this.#sps.set(id, { log2MaxFrameNum, mbs, maxRefs })
    return Buffer.concat([nal.subarray(0, 1), escapeRbsp(rbsp)])
  }

  #readPps(bits: BitReader): void {
    const id = bits.ue()
    const sps = this.#sps.get(bits.ue())
    const cabac = bits.u(1)
    bits.u(1)
    const sliceGroups = bits.ue()
    const activeRefs = bits.ue() + 1
    bits.ue()
    const weightedPred = bits.u(1)
    bits.u(2)
    bits.se()
    bits.se()
    bits.se()
    const deblockingControl = bits.u(1) === 1
    bits.u(1)
    const redundantPicCnt = bits.u(1) === 1
    if (!sps || cabac || sliceGroups || weightedPred) {
      this.#pps.delete(id)
      return
    }
    this.#pps.set(id, { id, sps, activeRefs, deblockingControl, redundantPicCnt })
  }
}

/** A slice of the source as it goes out: renumbered, and after copies also listing its
 *  references in the source's order and dropping the last copy. */
function rewriteSlice(nal: Buffer, header: SliceHeader, picture: NonNullable<Picture>): Buffer {
  const { frameNum, targets } = picture
  if (frameNum === header.frameNum && !targets) {
    return nal
  }
  const rbsp = unescapeRbsp(nal.subarray(1))
  const { log2MaxFrameNum } = header.pps.sps
  if (!targets) {
    writeBits(rbsp, header.frameNumAt, frameNum, log2MaxFrameNum)
    return Buffer.concat([nal.subarray(0, 1), escapeRbsp(rbsp)])
  }
  const bits = new BitWriter()
  bits.copy(rbsp, 0, header.frameNumAt)
  bits.u(frameNum, log2MaxFrameNum)
  bits.copy(rbsp, header.frameNumAt + log2MaxFrameNum, header.listAt)
  // ref_pic_list_modification_flag_l0, then each reference by its PicNum below the one before.
  bits.u(1, 1)
  let predicted = frameNum
  for (const target of targets) {
    bits.ue(0)
    bits.ue(predicted - target - 1)
    predicted = target
  }
  bits.ue(3)
  dropPictureBefore(bits)
  bits.copy(rbsp, header.listAt + 2, stopBit(rbsp))
  return Buffer.concat([nal.subarray(0, 1), escapeRbsp(bits.rbsp())])
}

/** dec_ref_pic_marking that drops the reference picture just before this one: the copy. */
function dropPictureBefore(bits: BitWriter): void {
  // adaptive_ref_pic_marking_mode_flag; memory_management_control_operation 1 with
  // difference_of_pic_nums_minus1 0; then 0, the end.
  bits.u(1, 1)
  bits.ue(1)
  bits.ue(0)
  bits.ue(0)
}

/** Reads an SPS's VUI; false when it may bound the decoder's buffer or carries HRD parameters. */
function vuiLeavesDpbFree(bits: BitReader): boolean {
  if (bits.u(1) === 0) {
    return true
  }
  if (bits.u(1) === 1 && bits.u(8) === 255) {
    bits.u(32)
  }
  if (bits.u(1) === 1) {
    bits.u(1)
  }
  if (bits.u(1) === 1) {
    bits.u(4)
    if (bits.u(1) === 1) {
      bits.u(24)
    }
  }
  if (bits.u(1) === 1) {
    bits.ue()
    bits.ue()
  }
  if (bits.u(1) === 1) {
    bits.u(65)
  }
  // nal_hrd_parameters_present_flag, vcl_hrd_parameters_present_flag
  if (bits.u(2) !== 0) {
    return false
  }
  bits.u(1)
  // bitstream_restriction_flag: its max_dec_frame_buffering would cap the extra reference.
  return bits.u(1) === 0
}

function expGolombLength(value: number): number {
  return 2 * Math.floor(Math.log2(value + 1)) + 1
}

/** The position of rbsp_stop_one_bit: the last bit set. */
function stopBit(rbsp: Buffer): number {
  let end = rbsp.length - 1
  while (end > 0 && rbsp[end] === 0) {
    end--
  }
  let bit = 7
  while (bit > 0 && ((rbsp[end] >> (7 - bit)) & 1) === 0) {
    bit--
  }
  return end * 8 + bit
}

/** Exp-Golomb bits of an RBSP; reads past the end as zeros. */
class BitReader {
  #at = 0

  constructor(private readonly bytes: Buffer) {}

  get position(): number {
    return this.#at
  }

  u(count: number): number {
    let value = 0
    for (let i = 0; i < count; i++) {
      const byte = this.bytes[this.#at >> 3] ?? 0
      value = value * 2 + ((byte >> (7 - (this.#at & 7))) & 1)
      this.#at++
    }
    return value
  }

  ue(): number {
    let zeros = 0
    while (this.u(1) === 0 && zeros < 32) {
      zeros++
    }
    return 2 ** zeros - 1 + this.u(zeros)
  }

  se(): number {
    const code = this.ue()
    return code & 1 ? (code + 1) / 2 : -code / 2
  }
}

class BitWriter {
  readonly #bits: number[] = []

  u(value: number, count: number): void {
    for (let i = count - 1; i >= 0; i--) {
      this.#bits.push(Math.floor(value / 2 ** i) & 1)
    }
  }

  ue(value: number): void {
    const code = value + 1
    const length = Math.floor(Math.log2(code))
    this.u(0, length)
    this.u(code, length + 1)
  }

  /** Bits [from, to) of `bytes`. */
  copy(bytes: Buffer, from: number, to: number): void {
    for (let at = from; at < to; at++) {
      this.#bits.push((bytes[at >> 3] >> (7 - (at & 7))) & 1)
    }
  }

  /** The bits with rbsp_trailing_bits: a one, then zeros to the byte. */
  rbsp(): Buffer {
    this.#bits.push(1)
    const bytes = Buffer.alloc(Math.ceil(this.#bits.length / 8))
    this.#bits.forEach((bit, i) => {
      bytes[i >> 3] |= bit << (7 - (i & 7))
    })
    return bytes
  }
}

function writeBits(bytes: Buffer, at: number, value: number, count: number): void {
  for (let i = 0; i < count; i++) {
    const bit = Math.floor(value / 2 ** (count - 1 - i)) & 1
    const index = (at + i) >> 3
    const mask = 1 << (7 - ((at + i) & 7))
    bytes[index] = bit ? bytes[index] | mask : bytes[index] & ~mask
  }
}

/** An RBSP from a NAL unit's payload: each emulation prevention byte (00 00 03) dropped. */
function unescapeRbsp(payload: Buffer): Buffer {
  const out = Buffer.allocUnsafe(payload.length)
  let length = 0
  let zeros = 0
  for (const byte of payload) {
    if (zeros >= 2 && byte === 3) {
      zeros = 0
      continue
    }
    zeros = byte === 0 ? zeros + 1 : 0
    out[length++] = byte
  }
  return out.subarray(0, length)
}

function escapeRbsp(rbsp: Buffer): Buffer {
  const out = Buffer.allocUnsafe(rbsp.length + Math.ceil(rbsp.length / 2))
  let length = 0
  let zeros = 0
  for (const byte of rbsp) {
    if (zeros >= 2 && byte <= 3) {
      out[length++] = 3
      zeros = 0
    }
    zeros = byte === 0 ? zeros + 1 : 0
    out[length++] = byte
  }
  return out.subarray(0, length)
}

/** Annex-B access units of a received H.264 track, each closed by its marker bit, starting at a
 *  keyframe (an IDR with its SPS: the tail of one whose first packets were lost has none). A
 *  sequence gap drops the frame it hit and every one after it up to the next keyframe;
 *  `needKeyframe` is true from then until one arrives. */
export class H264Depacketizer {
  #nals: Buffer[] = []
  #fragment: Buffer | undefined
  #nextSeq: number | null = null
  #keyed = false

  get needKeyframe(): boolean {
    return !this.#keyed
  }

  push(rtp: RtpPacket): Buffer | null {
    const { sequenceNumber, marker } = rtp.header
    if (this.#nextSeq !== null && sequenceNumber !== this.#nextSeq) {
      if (((sequenceNumber - this.#nextSeq) & 0xffff) > 0x8000) {
        // Behind the stream: a retransmission of a frame already dropped.
        return null
      }
      this.#nals = []
      this.#fragment = undefined
      this.#keyed = false
    }
    this.#nextSeq = (sequenceNumber + 1) & 0xffff
    const unit = H264RtpPayload.deSerialize(rtp.payload, this.#fragment)
    this.#fragment = unit.fragment
    if (unit.payload?.length) {
      this.#nals.push(unit.payload)
    }
    if (!marker) {
      return null
    }
    const accessUnit = Buffer.concat(this.#nals)
    this.#nals = []
    this.#fragment = undefined
    if (!this.#keyed) {
      const types = annexBNalUnits(accessUnit).map((nal) => nal[0] & 0x1f)
      this.#keyed = types.includes(NAL_IDR) && types.includes(NAL_SPS)
    }
    return this.#keyed && accessUnit.length ? accessUnit : null
  }
}
