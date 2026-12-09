import { randomBytes } from 'node:crypto'
import { H264RtpPayload, type RtpPacket } from 'werift'
import { describe, expect, it } from 'vitest'
import { H264Packetizer, OpusFramer, PCM_FRAME_BYTES } from './voice-rtp'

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

    let fragment: Buffer | undefined
    const units: Buffer[] = []
    for (const packet of packets) {
      const unit = H264RtpPayload.deSerialize(packet.payload, fragment)
      fragment = unit.fragment
      if (unit.payload?.length) {
        units.push(unit.payload)
      }
    }
    const startCode = Buffer.from([0, 0, 0, 1])
    expect(Buffer.concat(units)).toEqual(
      Buffer.concat([startCode, sps, startCode, pps, startCode, idr])
    )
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
