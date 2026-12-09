import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket as WsClient, type WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { parseBridgeFrame } from './voice-call-liveness'
import { callerSpeakerName, postCallTranscript } from './voice-call-transcript'
import { createVoiceRoutes } from './voice-routes'

const said = (who: string, text: string): string =>
  JSON.stringify({ type: 'transcript', who, text })

afterEach(() => {
  vi.useRealTimers()
})

describe('call transcripts', () => {
  it('post whole turns in batches while the call runs, then the rest at hang-up, in order', async () => {
    vi.useFakeTimers()
    const bridge = new EventEmitter()
    const posts: string[] = []
    postCallTranscript(
      bridge as unknown as WebSocket,
      { label: 'call', caller: 'keegan', botName: 'CEO' },
      async (text) => {
        posts.push(text)
      },
      60_000
    )
    bridge.emit('message', Buffer.from(said('you', 'What are')), false)
    bridge.emit('message', Buffer.from(said('you', ' you working on?')), false)
    bridge.emit('message', Buffer.from(JSON.stringify({ type: 'state', mic: 'on' })), false)
    bridge.emit('message', Buffer.alloc(4800), true)
    bridge.emit('message', Buffer.from(said('bot', 'The voice')), false)
    bridge.emit('message', Buffer.from(said('bot', ' link fix.')), false)
    await vi.advanceTimersByTimeAsync(60_000)
    // A quiet minute posts nothing.
    await vi.advanceTimersByTimeAsync(60_000)
    bridge.emit('message', Buffer.from(said('you', 'Thanks, bye.')), false)
    bridge.emit('close')
    await vi.runAllTimersAsync()
    expect(posts).toEqual([
      'keegan: What are you working on?\nCEO: The voice link fix.',
      'keegan: Thanks, bye.'
    ])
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
    const toThread = async (text: string): Promise<void> => {
      posts.push(text)
      posted.resolve(text)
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
