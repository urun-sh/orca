import { afterEach, describe, expect, it } from 'vitest'
import { WebSocketServer, type WebSocket } from 'ws'
import type { AddressInfo } from 'node:net'
import { once } from 'node:events'
import { connectGptLive } from './gpt-live-connection'
import { VoiceCall, type VoiceCallNotice } from './voice-call'

type Frame = Record<string, unknown> & { type: string }

type FakeHub = {
  baseUrl: string
  authorization: () => string | undefined
  frames: Frame[]
  /** The first frame of this type the client sent, now or later. */
  frame: (type: string) => Promise<Frame>
  send: (frame: object) => void
  close: () => Promise<void>
}

// A GPT-Live hub as the public spec has it: the first frame must be session.start, a delegation
// carries only its id, and context appends name an announced delegation.
async function fakeHub(): Promise<FakeHub> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' })
  await once(wss, 'listening')
  const frames: Frame[] = []
  const waiting: { type: string; resolve: (frame: Frame) => void }[] = []
  let authorization: string | undefined
  let client: WebSocket | null = null
  wss.on('connection', (socket, request) => {
    authorization = request.headers.authorization
    client = socket
    socket.on('message', (data) => {
      const frame = JSON.parse(data.toString()) as Frame
      frames.push(frame)
      for (const wait of waiting.filter((entry) => entry.type === frame.type)) {
        wait.resolve(frame)
      }
      if (frame.type === 'session.start') {
        socket.send(JSON.stringify({ type: 'session.started', session: { id: 'sess_1' } }))
      }
    })
  })
  return {
    baseUrl: `http://127.0.0.1:${(wss.address() as AddressInfo).port}`,
    authorization: () => authorization,
    frames,
    frame: (type) => {
      const seen = frames.find((frame) => frame.type === type)
      if (seen) {
        return Promise.resolve(seen)
      }
      const { promise, resolve } = Promise.withResolvers<Frame>()
      waiting.push({ type, resolve })
      return promise
    },
    send: (frame) => client?.send(JSON.stringify(frame)),
    close: async () => {
      for (const socket of wss.clients) {
        socket.terminate()
      }
      wss.close()
      await once(wss, 'close')
    }
  }
}

let hub: FakeHub | null = null
afterEach(async () => {
  await hub?.close()
  hub = null
})

describe('VoiceCall', () => {
  it('runs a spoken request as a bot turn and speaks the answer under its delegation', async () => {
    hub = await fakeHub()
    const live = hub
    const requests: string[] = []
    const heard = Promise.withResolvers<Buffer>()
    const notices: VoiceCallNotice[] = []
    const call = await VoiceCall.start({
      botName: 'Scout',
      settleMs: 0,
      connect: (options) => connectGptLive({ ...options, baseUrl: live.baseUrl, apiKey: 'k-test' }),
      runTurn: async (request) => {
        requests.push(request)
        return 'Two pull requests are open.'
      },
      sendAudio: (pcm) => heard.resolve(pcm),
      notify: (notice) => notices.push(notice)
    })

    expect(live.authorization()).toBe('Bearer k-test')
    expect(live.frames[0]).toMatchObject({
      type: 'session.start',
      session: {
        model: 'voice-agent',
        audio: { format: { type: 'audio/pcm', rate: 24000 } },
        delegation: { type: 'client' }
      }
    })

    call.audio(Buffer.from([1, 2, 3, 4]))
    expect((await live.frame('session.input_audio.append')).audio).toBe(
      Buffer.from([1, 2, 3, 4]).toString('base64')
    )

    live.send({ type: 'session.output_audio.delta', delta: Buffer.from([9, 8]).toString('base64') })
    expect([...(await heard.promise)]).toEqual([9, 8])

    live.send({ type: 'session.input_transcript.delta', delta: 'how many PRs ' })
    live.send({ type: 'session.input_transcript.delta', delta: 'are open?' })
    live.send({ type: 'session.delegation.created', delegation: { id: 'del_1' } })
    const spoken = await live.frame('session.commentary.append')

    expect(requests).toEqual(['how many PRs are open?'])
    expect(spoken.delegation_id).toBe('del_1')
    expect(spoken.content).toContain('Two pull requests are open.')
    expect(notices).toContainEqual({ type: 'answered', text: 'Two pull requests are open.' })
    call.end('done')
  })

  it('tells the caller when the bot could not take the request, under that delegation', async () => {
    hub = await fakeHub()
    const live = hub
    await VoiceCall.start({
      botName: 'Scout',
      settleMs: 0,
      connect: (options) => connectGptLive({ ...options, baseUrl: live.baseUrl, apiKey: 'k' }),
      runTurn: async () => {
        throw new Error('bot_paused')
      },
      sendAudio: () => {},
      notify: () => {}
    })
    live.send({ type: 'session.input_transcript.delta', delta: 'deploy it' })
    live.send({ type: 'session.delegation.created', delegation: { id: 'del_9' } })
    const spoken = await live.frame('session.commentary.append')
    expect(spoken.delegation_id).toBe('del_9')
    expect(spoken.content).toContain('bot_paused')
  })
})
