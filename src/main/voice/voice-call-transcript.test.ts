import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket as WsClient, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { parseBridgeFrame } from './voice-call-liveness'
import {
  callerSpeakerName,
  postCallTranscript,
  transcriptPosts,
  type VoiceTranscriptThread
} from './voice-call-transcript'
import { createVoiceRoutes } from './voice-routes'

const said = (who: string, text: string): string =>
  JSON.stringify({ type: 'transcript', who, text })

afterEach(() => {
  vi.useRealTimers()
})

describe('call transcripts', () => {
  it('post only what is new each minute, the rest at hang-up, then the whole call as a file', async () => {
    vi.useFakeTimers({ now: new Date('2026-07-01T21:00:00Z') })
    const bridge = new EventEmitter()
    const sent: string[] = []
    const files: { name: string; text: string }[] = []
    postCallTranscript(
      bridge as unknown as WebSocket,
      { label: 'call', caller: 'keegan', botName: 'CEO' },
      {
        post: async (text) => {
          sent.push(text)
        },
        attach: async ({ name, text }) => {
          files.push({ name, text })
        }
      },
      60_000
    )
    bridge.emit('message', Buffer.from(said('you', 'What are')), false)
    bridge.emit('message', Buffer.from(said('you', ' you working on?')), false)
    bridge.emit('message', Buffer.from(JSON.stringify({ type: 'state', mic: 'on' })), false)
    bridge.emit('message', Buffer.alloc(4800), true)
    bridge.emit('message', Buffer.from(said('bot', 'The voice')), false)
    await vi.advanceTimersByTimeAsync(60_000)
    // The bot's turn goes on past the minute; only its new words follow.
    bridge.emit('message', Buffer.from(said('bot', ' link fix.')), false)
    await vi.advanceTimersByTimeAsync(60_000)
    // A quiet minute posts nothing.
    await vi.advanceTimersByTimeAsync(60_000)
    bridge.emit('message', Buffer.from(said('you', 'Thanks, bye.')), false)
    bridge.emit('close')
    await vi.runAllTimersAsync()
    expect(sent).toEqual([
      'keegan: What are you working on?\nCEO: The voice',
      'CEO: link fix.',
      'keegan: Thanks, bye.'
    ])
    expect(files).toEqual([
      {
        name: 'CEO-call-2026-07-01T21-00Z.txt',
        text: 'Call with CEO by keegan, 2026-07-01T21:00:00.000Z to 2026-07-01T21:03:00.000Z\n\nkeegan: What are you working on?\nCEO: The voice link fix.\nkeegan: Thanks, bye.\n'
      }
    ])
  })

  it("post a joined meeting's chat messages, the bot's own as the bot, between the spoken turns", async () => {
    vi.useFakeTimers({ now: new Date('2026-07-01T21:00:00Z') })
    const bridge = new EventEmitter()
    const sent: string[] = []
    postCallTranscript(
      bridge as unknown as WebSocket,
      { label: 'call', caller: 'keegan', botName: 'CEO' },
      {
        post: async (text) => {
          sent.push(text)
        },
        attach: async () => {}
      },
      60_000
    )
    const chat = (frame: Record<string, unknown>): void => {
      bridge.emit(
        'message',
        Buffer.from(JSON.stringify({ type: 'meeting-chat', at: 1, ...frame })),
        false
      )
    }
    bridge.emit('message', Buffer.from(said('you', 'Can you share the')), false)
    chat({ from: 'Ada', text: 'what is the repo?' })
    bridge.emit('message', Buffer.from(said('you', ' repo?')), false)
    chat({ from: 'You', text: 'https://github.com/urun-sh/urun-live', self: true })
    bridge.emit('message', Buffer.from(said('bot', 'It is in the chat.')), false)
    bridge.emit('close')
    await vi.runAllTimersAsync()
    expect(sent).toEqual([
      'keegan: Can you share the\nAda in the meeting chat: what is the repo?\nkeegan: repo?\nCEO in the meeting chat: https://github.com/urun-sh/urun-live\nCEO: It is in the chat.'
    ])
  })

  it('split a batch into posts under the cap without losing or reordering a word', () => {
    const lines = [
      ...Array.from({ length: 40 }, (_, at) => `CEO: point ${at} ${'and more '.repeat(20)}`),
      `keegan: ${'x'.repeat(9_000)}`,
      `CEO: ${'word '.repeat(2_000)}`
    ]
    const posts = transcriptPosts(lines, 3_500)
    expect(posts.every((post) => post.length <= 3_500)).toBe(true)
    expect(posts.join('\n').replace(/\s+/g, '')).toBe(lines.join('\n').replace(/\s+/g, ''))
  })

  it('name the caller by an email name, and never by a Slack user id', () => {
    expect(callerSpeakerName('keegan@urun.sh')).toBe('keegan')
    expect(callerSpeakerName('U09RWUZ6HTP')).toBe('Caller')
    expect(callerSpeakerName('Keegan McCallum')).toBe('Keegan McCallum')
  })

  it("reach the thread of the link whose grant picks up the call, and no other call's", async () => {
    let port = 0
    const routes = createVoiceRoutes({
      bridges: new VoiceBridges(),
      listenerPort: () => port,
      startBridge: async (_botId, url) => {
        const extension = new WsClient(url)
        extension.on('open', () =>
          extension.send(JSON.stringify({ type: 'ready', sessionId: 's' }))
        )
        // The caller's first frame is its speech; the bot leg answers, then hangs up.
        extension.on('message', () => {
          extension.send(said('you', 'Hello?'))
          extension.send(said('bot', 'Hi Ana.'))
          extension.close(1000)
        })
        return 'chat-1'
      },
      setComputer: async () => {},
      restartAgent: async () => true,
      admin: {
        enabled: () => true,
        verify: async (grant, botId) =>
          (grant === 'c1' || grant === 'c2') && botId === 'bot-1'
            ? { by: 'ana@urun.sh', kind: 'call' as const }
            : null,
        origin: () => 'https://admin.urun.sh',
        bots: () => [{ id: 'bot-1', name: 'Ada' }]
      }
    })
    const server = createServer()
    server.on('upgrade', (request, socket, head) => routes.upgrade(request, socket, head))
    const listening = Promise.withResolvers<void>()
    server.listen(0, '127.0.0.1', listening.resolve)
    await listening.promise
    port = (server.address() as AddressInfo).port
    const call = async (grant: string): Promise<void> => {
      const warm = await routes.prewarm(grant, 'bot-1')
      if (warm.status !== 202) {
        throw new Error(warm.body.error)
      }
      const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
        headers: { origin: 'https://admin.urun.sh' }
      })
      const closed = Promise.withResolvers<void>()
      browser.on('open', () =>
        browser.send(
          JSON.stringify({ type: 'start', grant, botId: 'bot-1', warmId: warm.body.warmId })
        )
      )
      browser.on('message', (data) => {
        if (parseBridgeFrame(data)?.type === 'ready') {
          browser.send(Buffer.alloc(4800))
        }
      })
      browser.on('close', () => closed.resolve())
      await closed.promise
    }
    const posted = Promise.withResolvers<string>()
    const posts: string[] = []
    const toThread: VoiceTranscriptThread = {
      post: async (text) => {
        posts.push(text)
        posted.resolve(text)
      },
      attach: async () => {}
    }
    routes.transcriptTo('c1', toThread)
    await call('c1')
    expect(await posted.promise).toBe('ana: Hello?\nAda: Hi Ana.')
    await call('c2')
    expect(posts).toEqual(['ana: Hello?\nAda: Hi Ana.'])
    routes.close()
    server.close()
  })
})
