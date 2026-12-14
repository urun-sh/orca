import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocket as WsClient } from 'ws'
import { describe, expect, it } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { createVoiceRoutes } from './voice-routes'

type Frame = { type: string; reason?: string; sessionId?: string }

describe('warm calls', () => {
  it('dial before pickup, attach once, and never cold-start or rewarm a call link', async () => {
    let port = 0
    const starts: string[] = []
    // The next bot leg ends right after ready, as when its live session's upstream hangs up.
    let dropNext: PromiseWithResolvers<void> | null = null
    const routes = createVoiceRoutes({
      bridges: new VoiceBridges(),
      listenerPort: () => port,
      startBridge: async (_botId, url) => {
        starts.push(url)
        const extension = new WsClient(url)
        const sessionId = `s-${starts.length}`
        const drop = dropNext
        dropNext = null
        extension.on('open', () => {
          extension.send(JSON.stringify({ type: 'ready', sessionId }))
          if (drop) {
            extension.send(JSON.stringify({ type: 'ended', reason: 'upstream closed' }))
            extension.on('close', () => drop.resolve())
            extension.close(1000)
          }
        })
        return 'chat-1'
      },
      setComputer: async () => {},
      restartAgent: async () => true,
      admin: {
        enabled: () => true,
        // 'c1' is a call link's grant for bot-1; 'v1' an admin's.
        verify: async (grant, botId) =>
          grant === 'c1' && botId === 'bot-1'
            ? { by: 'ana@urun.sh', kind: 'call' as const }
            : grant === 'v1'
              ? { by: 'ana@urun.sh', kind: 'admin' as const }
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
    /** The first ready or ended frame a caller with this start frame gets. */
    const call = (start: object): Promise<Frame> => {
      const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
        headers: { origin: 'https://admin.urun.sh' }
      })
      const { promise, resolve } = Promise.withResolvers<Frame>()
      browser.on('open', () => browser.send(JSON.stringify({ type: 'start', ...start })))
      browser.on('message', (data) => {
        const frame = JSON.parse(String(data)) as Frame
        if (frame.type === 'ready' || frame.type === 'ended') {
          resolve(frame)
          browser.close()
        }
      })
      return promise
    }

    const warm = await routes.prewarm('c1', 'bot-1')
    expect(warm.status).toBe(202)
    expect(starts.length).toBe(1)
    expect(await routes.prewarm('c1', 'bot-1')).toEqual(warm)
    expect(starts.length).toBe(1)
    if (warm.status !== 202) {
      return
    }
    const { warmId } = warm.body

    expect(await call({ grant: 'c1', botId: 'bot-1' })).toEqual({
      type: 'ended',
      reason: 'this call link is missing its warm call id'
    })
    expect(await call({ grant: 'c1', botId: 'bot-1', warmId })).toEqual({
      type: 'ready',
      sessionId: 's-1'
    })
    expect(starts.length).toBe(1)
    expect(await call({ grant: 'c1', botId: 'bot-1', warmId })).toEqual({
      type: 'ended',
      reason: 'this call link was already used'
    })
    expect(await routes.prewarm('c1', 'bot-1')).toEqual({
      status: 409,
      body: { error: 'this call link was already used' }
    })
    // An admin's warm id that names no warm call here dials cold.
    expect(await call({ grant: 'v1', botId: 'bot-1', warmId: 'never-issued' })).toEqual({
      type: 'ready',
      sessionId: 's-2'
    })
    expect(await routes.prewarm('c2', 'bot-1')).toEqual({
      status: 401,
      body: { error: 'unauthorized' }
    })
    // A warm whose bot leg ended before pickup hands the caller nothing of its own: it dials cold.
    const dropped = Promise.withResolvers<void>()
    dropNext = dropped
    const dead = await routes.prewarm('v1', 'bot-1')
    await dropped.promise
    expect(dead.status).toBe(202)
    if (dead.status !== 202) {
      return
    }
    expect(await call({ grant: 'v1', botId: 'bot-1', warmId: dead.body.warmId })).toEqual({
      type: 'ready',
      sessionId: 's-4'
    })
    routes.close()
    server.close()
  })

  it('passes on what the caller sends right after ready while the WebRTC leg still settles', async () => {
    let port = 0
    const routes = createVoiceRoutes({
      bridges: new VoiceBridges(),
      listenerPort: () => port,
      startBridge: async (_botId, url) => {
        const extension = new WsClient(url)
        extension.on('open', () =>
          extension.send(JSON.stringify({ type: 'ready', sessionId: 's-1' }))
        )
        extension.on('message', (data) => {
          const { type } = JSON.parse(String(data)) as Frame
          extension.send(JSON.stringify({ type: 'seen', reason: type }))
        })
        return 'chat-1'
      },
      setComputer: async () => {},
      restartAgent: async () => true,
      admin: {
        enabled: () => true,
        verify: async () => ({ by: 'ana@urun.sh', kind: 'call' as const }),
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
    const warm = await routes.prewarm('c1', 'bot-1')
    if (warm.status !== 202) {
      throw new Error(`prewarm answered ${warm.status}`)
    }
    // The ready a warm call held reaches the page before its leg's offer; the page clicks at once.
    const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
      headers: { origin: 'https://admin.urun.sh' }
    })
    // Once the page has both ready and the offer the call is piped; a frame after that marks the end.
    const seen: string[] = []
    const done = Promise.withResolvers<string[]>()
    let pending = 2
    const settled = (): void => {
      pending -= 1
      if (pending === 0) {
        browser.send(JSON.stringify({ type: 'after' }))
      }
    }
    browser.on('open', () =>
      browser.send(
        JSON.stringify({
          type: 'start',
          grant: 'c1',
          botId: 'bot-1',
          warmId: warm.body.warmId,
          rtc: true
        })
      )
    )
    browser.on('message', (data) => {
      const frame = JSON.parse(String(data)) as Frame
      if (frame.type === 'ready') {
        browser.send(JSON.stringify({ type: 'create' }))
        settled()
      } else if (frame.type === 'rtc.offer') {
        settled()
      } else if (frame.type === 'seen' && (frame.reason === 'create' || frame.reason === 'after')) {
        seen.push(frame.reason)
        if (frame.reason === 'after') {
          done.resolve(seen)
        }
      } else if (frame.type === 'ended') {
        done.resolve([`ended: ${frame.reason}`])
      }
    })
    expect(await done.promise).toEqual(['create', 'after'])
    browser.close()
    routes.close()
    server.close()
  })

  // Item 2760: the call's media goes to and from the caller, so the bot starts its voice session in the
  // region the page picked as the caller's nearest; a name Orca cannot pass on leaves the call as it was.
  it("puts the page's region on the bot's bridge URL, cold and warm", async () => {
    let port = 0
    const starts: string[] = []
    const routes = createVoiceRoutes({
      bridges: new VoiceBridges(),
      listenerPort: () => port,
      startBridge: async (_botId, url) => {
        starts.push(url)
        const extension = new WsClient(url)
        extension.on('open', () =>
          extension.send(JSON.stringify({ type: 'ready', sessionId: `s-${starts.length}` }))
        )
        return 'chat-1'
      },
      setComputer: async () => {},
      restartAgent: async () => true,
      admin: {
        enabled: () => true,
        verify: async (grant) => ({
          by: 'ana@urun.sh',
          kind: grant === 'c1' ? ('call' as const) : ('admin' as const)
        }),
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
    const call = (start: object): Promise<Frame> => {
      const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
        headers: { origin: 'https://admin.urun.sh' }
      })
      const { promise, resolve } = Promise.withResolvers<Frame>()
      browser.on('open', () => browser.send(JSON.stringify({ type: 'start', ...start })))
      browser.on('message', (data) => {
        const frame = JSON.parse(String(data)) as Frame
        if (frame.type === 'ready' || frame.type === 'ended') {
          resolve(frame)
          browser.close()
        }
      })
      return promise
    }
    const region = (url: string | undefined): string | null =>
      url ? new URL(url).searchParams.get('region') : 'no dial'

    expect((await call({ grant: 'v1', botId: 'bot-1', region: 'lax' })).type).toBe('ready')
    expect(region(starts[0])).toBe('lax')
    expect((await call({ grant: 'v1', botId: 'bot-1', region: 'not a region!' })).type).toBe('ready')
    expect(region(starts[1])).toBeNull()
    const warm = await routes.prewarm('c1', 'bot-1', 'east')
    expect(warm.status).toBe(202)
    expect(region(starts[2])).toBe('east')
    routes.close()
    server.close()
  })
})
