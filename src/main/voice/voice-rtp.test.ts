import { randomBytes } from 'node:crypto'
import type { RtpPacket } from 'werift'
import { describe, expect, it } from 'vitest'
import {
  H264Depacketizer,
  H264Hold,
  H264Packetizer,
  OpusFramer,
  PCM_FRAME_BYTES
} from './voice-rtp'

describe('H.264 packetizing', () => {
  it('round-trips an access unit through RTP, FU-A fragments included', () => {
    const sps = Buffer.from([0x67, 0x42, 0xc0, 0x1f, 0xda, 0x01, 0x40])
    const pps = Buffer.from([0x68, 0xce, 0x3c, 0x80])
    const idr = Buffer.concat([Buffer.from([0x65]), randomBytes(5000)])
    const accessUnit = Buffer.concat([
      Buffer.from([0, 0, 0, 1]),
      sps,
      Buffer.from([0, 0, 1]),
      pps,
      Buffer.from([0, 0, 0, 1]),
      idr
    ])
    const packets = new H264Packetizer(() => 1000).push(accessUnit)

    expect(packets.length).toBeGreaterThan(5)
    expect(packets.every((p) => p.header.timestamp === packets[0].header.timestamp)).toBe(true)
    expect(packets.map((p) => p.header.marker)).toEqual(
      packets.map((_, i) => i === packets.length - 1)
    )
    expect(packets.map((p) => p.header.sequenceNumber)).toEqual(packets.map((_, i) => i))
    expect(packets.every((p) => p.serialize().length <= 1200)).toBe(true)

    const depacketizer = new H264Depacketizer()
    const units = packets.map((packet) => depacketizer.push(packet))
    const startCode = Buffer.from([0, 0, 0, 1])
    expect(units.slice(0, -1).every((unit) => unit === null)).toBe(true)
    expect(units.at(-1)).toEqual(Buffer.concat([startCode, sps, startCode, pps, startCode, idr]))
  })

  it('drops frames from a sequence gap up to the next whole keyframe', () => {
    const keyframe = Buffer.from([0, 0, 0, 1, 0x67, 0x42, 0, 0, 0, 1, 0x65, 9, 9])
    const delta = Buffer.from([0, 0, 0, 1, 0x41, 7, 7])
    const packetizer = new H264Packetizer(() => 0)
    const [key, lost, late, headLost, nextKey] = [keyframe, delta, delta, keyframe, keyframe].map(
      (unit) => packetizer.push(unit)
    )
    const depacketizer = new H264Depacketizer()
    const push = (packets: RtpPacket[]): Buffer | null | undefined =>
      packets.map((packet) => depacketizer.push(packet)).at(-1)

    expect(push(key)).toEqual(keyframe)
    expect(push(late)).toBeNull()
    expect(depacketizer.needKeyframe).toBe(true)
    expect(push(lost)).toBeNull()
    // An IDR whose SPS packet was lost cannot start decoding.
    expect(push(headLost.slice(1))).toBeNull()
    expect(depacketizer.needKeyframe).toBe(true)
    expect(push(nextKey)).toEqual(keyframe)
    expect(depacketizer.needKeyframe).toBe(false)
  })

  it('holds an LTX stream with skipped reference pictures its own pictures decode around', () => {
    const au = (...nals: string[]): Buffer =>
      Buffer.from(nals.map((nal) => `00000001${nal}`).join(''), 'hex')
    const hold = new H264Hold()
    expect(hold.frame()).toBeNull()
    // LTX's own parameter sets (Constrained Baseline, 960x544, CAVLC, frame_num-ordered pictures)
    // and the first bytes of its first slices: an IDR, then P frames with frame_num 1 to 3.
    const sent = [
      hold.pass(au('6742c01f95900f0116c05a80808081', '68cb8f20', '65b80202fc298060a618000868a4')),
      hold.pass(au('61e03817ebab4dd6ababdf59beb5')),
      hold.frame(),
      hold.frame(),
      hold.pass(au('61e05405fad89569bd6ab7bf59bf')),
      hold.pass(au('61e0602fd7ab5789f7be4f5a9570'))
    ].map((unit) => unit?.toString('hex'))
    // Checked with ffmpeg -err_detect explode, JM and openh264 on a recorded LTX stream: each copy
    // decodes as the picture before it, and LTX's pictures as without the copies.
    expect(sent).toEqual([
      // max_num_ref_frames 3 -> 4
      '000000016742c01f95940f0116c05a808080810000000168cb8f200000000165b80202fc298060a618000868a4',
      '0000000161e03817ebab4dd6ababdf59beb5',
      // frame_num 2, every macroblock skipped from the one reference
      '00000001219a0594007f98',
      // frame_num 3, dropping the copy before it
      '00000001219a07aba003fcc0',
      // frame_num 4: references by PicNum 1 then 0, dropping the copy
      '0000000161e095bc9585fad89569bd6ab7bf59bf',
      // frame_num 5
      '0000000161e0a02fd7ab5789f7be4f5a9570'
    ])
  })
})

describe('Opus framing', () => {
  it('cuts uneven PCM chunks into in-order 20 ms frames, stamped ahead through a burst and to the clock after a gap', () => {
    let now = 0
    const frames: Buffer[] = []
    const framer = new OpusFramer(
      (frame) => {
        frames.push(frame)
        return Buffer.from([frames.length])
      },
      () => now
    )
    const pcm = randomBytes(PCM_FRAME_BYTES * 5 + 100)
    const burst: RtpPacket[] = []
    let offset = 0
    for (const size of [700, 1500, 1, 2699, pcm.length - 4900]) {
      burst.push(...framer.push(pcm.subarray(offset, offset + size)))
      offset += size
    }

    expect(Buffer.concat(frames)).toEqual(pcm.subarray(0, PCM_FRAME_BYTES * 5))
    expect(burst.map((p) => p.header.sequenceNumber)).toEqual([0, 1, 2, 3, 4])
    expect(burst.map((p) => p.header.timestamp)).toEqual([0, 960, 1920, 2880, 3840])
    expect(burst.map((p) => p.header.marker)).toEqual([true, false, false, false, false])

    now = 1000
    const [resumed] = framer.push(randomBytes(PCM_FRAME_BYTES))
    expect(resumed.header.sequenceNumber).toBe(5)
    expect(resumed.header.timestamp).toBe(48_000)
    expect(resumed.header.marker).toBe(true)
  })
})
