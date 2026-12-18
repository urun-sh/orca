import { EventEmitter } from 'node:events'
import type { WebSocket } from 'ws'
import { describe, expect, it } from 'vitest'
import type { VoiceDialer, VoiceDialResult } from './voice-dial'
import { JoinCalls, meetingLink } from './voice-join-call'

const bot = { id: 'b1', name: 'CEO' }
const status = (text: string): Buffer => Buffer.from(JSON.stringify({ type: 'status', text }))

/** A room's relay as Orca's end of the bridge sees it. */
class FakePeer extends EventEmitter {
  readonly OPEN = 1
  readyState = 1
  readonly sent: string[] = []
  send(data: string): void {
    this.sent.push(data)
  }
  close(): void {
    this.readyState = 3
    this.emit('close')
  }
  terminate(): void {
    this.close()
  }
}

type Thread = { posts: string[]; post: (text: string) => Promise<void>; attach: () => Promise<void> }

function thread(): Thread {
  const posts: string[] = []
  return { posts, post: async (text) => void posts.push(text), attach: async () => {} }
}

describe('a bot joining a meeting', () => {
  it('posts the room statuses once each, including the reason it did not get in', async () => {
    const posts = thread()
    const calls = new JoinCalls()
    const call = calls.join({
      bot,
      meeting: { url: 'https://meet.google.com/abc-defg-hij', name: 'CEO' },
      dial: async (_meeting, dialer): Promise<VoiceDialResult> => {
        dialer.forward(status('Asking to be let in'), false)
        dialer.forward(status("I didn't get into the meeting (host_denied): denied"), false)
        return { failed: "I didn't get into the meeting (host_denied): denied" }
      },
      thread: posts
    })
    await call.ended
    expect(posts.posts).toEqual([
      'Asking to be let in',
      "I didn't get into the meeting (host_denied): denied"
    ])
  })

  it('leaving a live meeting sends stop and ends when the room closes the relay', async () => {
    const peer = new FakePeer()
    const calls = new JoinCalls()
    const call = calls.join({
      bot,
      meeting: { url: 'https://meet.google.com/abc-defg-hij', name: 'CEO' },
      dial: async () => ({ peer: peer as unknown as WebSocket })
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(call.state).toBe('live')
    expect(calls.leave(bot.id)).toBe(call)
    expect(peer.sent).toEqual([JSON.stringify({ type: 'stop' })])
    peer.close()
    await call.ended
    expect(call.state).toBe('ended')
    // Ended, the bot can join again.
    expect(calls.leave(bot.id)).toBeNull()
  })

  it('leaving before the dial pairs stops the dial', async () => {
    let dialer: VoiceDialer | undefined
    const dialed = Promise.withResolvers<VoiceDialResult>()
    const posts = thread()
    const call = new JoinCalls().join({
      bot,
      meeting: { url: 'https://meet.google.com/abc-defg-hij', name: 'CEO' },
      dial: (_meeting, d) => {
        dialer = d
        d.onGone(() => dialed.resolve({ failed: 'the call gave up' }))
        return dialed.promise
      },
      thread: posts
    })
    call.leave('asked to leave')
    expect(dialer?.gone()).toBe(true)
    await call.ended
    expect(posts.posts).toEqual([])
  })

  it('takes one https link and leaves which services it can join to urun-live', () => {
    expect(meetingLink('<https://zoom.us/j/123?pwd=x>')).toBe('https://zoom.us/j/123?pwd=x')
    expect(meetingLink('https://webex.example/meet/1')).toBe('https://webex.example/meet/1')
    expect(meetingLink('http://meet.google.com/abc-defg-hij')).toBeNull()
    expect(meetingLink('https://meet.google.com/abc --relay ws://evil')).toBeNull()
  })
})
