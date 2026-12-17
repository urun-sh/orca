import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { WebSocket as WsClient, type WebSocket } from 'ws'
import { describe, expect, it } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { hostsLiveCall } from './voice-call-hosts'
import { createVoiceRoutes } from './voice-routes'

function upgradeRequest(
  url: string,
  { remoteAddress = '127.0.0.1', headers = {} }: { remoteAddress?: string; headers?: object } = {}
): IncomingMessage {
  return { url, headers, socket: { remoteAddress } } as unknown as IncomingMessage
}

function refusedSocket() {
  const seen = { written: '', destroyed: false }
  const socket = {
    write: (chunk: string) => {
      seen.written += chunk
      return true
    },
    destroy: () => {
      seen.destroyed = true
    }
  } as unknown as Duplex
  return { socket, seen }
}

describe('voice bridge', () => {
  it('opens a token once, only straight from loopback, and never after 30 s', async () => {
    let now = 0
    const bridges = new VoiceBridges(() => now)
    const call = bridges.mint()
    const path = `/voice/bridge/${call.token}`
    expect(call.token).toMatch(/^[\w-]{43}$/)
    expect(
      bridges.claim(upgradeRequest(path, { headers: { 'x-forwarded-for': '100.64.0.7' } }))
    ).toBeNull()
    expect(bridges.claim(upgradeRequest(path, { remoteAddress: '100.64.0.7' }))).toBeNull()
    expect(bridges.claim(upgradeRequest(`/voice/bridge/${'a'.repeat(43)}`))).toBeNull()

    const pair = bridges.claim(upgradeRequest(path, { remoteAddress: '::ffff:127.0.0.1' }))
    expect(pair).toBeTypeOf('function')
    expect(bridges.claim(upgradeRequest(path))).toBeNull()
    const extension = {} as WebSocket
    pair?.(extension)
    await expect(call.paired).resolves.toBe(extension)

    const late = bridges.mint()
    // Unarmed, a token waits for a command still queued in the bot's chat.
    now = 60_000
    const queued = bridges.claim(upgradeRequest(`/voice/bridge/${late.token}`))
    expect(queued).toBeTypeOf('function')

    const armed = bridges.mint()
    armed.arm()
    now = 90_000
    expect(bridges.claim(upgradeRequest(`/voice/bridge/${armed.token}`))).toBeNull()
    await expect(armed.paired).resolves.toBeNull()
  })

  it('refuses a forwarded bridge with 404 and a call from another Origin with 403', () => {
    const bridges = new VoiceBridges()
    const routes = createVoiceRoutes({
      bridges,
      listenerPort: () => 6768,
      startBridge: async () => 'chat-1',
      setComputer: async () => {},
      restartAgent: async () => true,
      admin: {
        enabled: () => true,
        verify: async () => ({ by: 'ana@urun.sh', kind: 'admin' as const }),
        origin: () => 'https://admin.urun.sh',
        bots: () => [{ id: 'bot-1', name: 'Ada' }]
      }
    })
    const { token } = bridges.mint()
    const forwarded = refusedSocket()
    const bridgePath = `/voice/bridge/${token}`
    const viaServe = upgradeRequest(bridgePath, { headers: { 'x-forwarded-for': '100.64.0.7' } })
    expect(routes.upgrade(viaServe, forwarded.socket, Buffer.alloc(0))).toBe(true)
    expect(forwarded.seen).toEqual({
      written: 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      destroyed: true
    })

    const foreign = refusedSocket()
    const call = upgradeRequest('/voice/call', { headers: { origin: 'https://evil.example' } })
    expect(routes.upgrade(call, foreign.socket, Buffer.alloc(0))).toBe(true)
    expect(foreign.seen).toEqual({
      written: 'HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n',
      destroyed: true
    })
    // The refused forward spent nothing: the extension's own connect still pairs.
    expect(bridges.claim(upgradeRequest(bridgePath))).toBeTypeOf('function')
    routes.close()
  })

  it('restarts a bot agent whose extension fails the start once, and never a busy one', async () => {
    const call = async (restartAgent: () => Promise<boolean>) => {
      const starts: string[] = []
      let port = 0
      const routes = createVoiceRoutes({
        bridges: new VoiceBridges(),
        listenerPort: () => port,
        startBridge: async (_botId, url) => {
          starts.push(url)
          const extension = new WsClient(url)
          extension.on('open', () => {
            extension.send(JSON.stringify({ type: 'status', text: 'connecting…' }))
            extension.send(
              JSON.stringify(
                starts.length === 1
                  ? { type: 'ended', reason: 'uRun Live failed to start: 401' }
                  : { type: 'ready', sessionId: 's-2' }
              )
            )
          })
          return 'chat-1'
        },
        setComputer: async () => {},
        restartAgent,
        admin: {
          enabled: () => true,
          verify: async () => ({ by: 'ana@urun.sh', kind: 'admin' as const }),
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
      const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
        headers: { origin: 'https://admin.urun.sh' }
      })
      const frames: { type: string; text?: string; reason?: string }[] = []
      const settled = Promise.withResolvers<void>()
      browser.on('message', (data) => {
        const frame = JSON.parse(String(data))
        frames.push(frame)
        if (frame.type === 'ready' || frame.type === 'ended') {
          settled.resolve()
        }
      })
      browser.on('open', () =>
        browser.send(JSON.stringify({ type: 'start', grant: 'g', botId: 'bot-1' }))
      )
      await settled.promise
      browser.close()
      routes.close()
      server.close()
      return { starts: starts.length, last: frames.at(-1), statuses: frames.map((f) => f.text) }
    }

    let restarts = 0
    const stale = await call(async () => ++restarts > 0)
    expect(restarts).toBe(1)
    expect(stale.starts).toBe(2)
    expect(stale.last).toEqual({ type: 'ready', sessionId: 's-2' })
    expect(stale.statuses).toContain("restarted Ada's agent; calling again…")

    const busy = await call(async () => false)
    expect(busy.starts).toBe(1)
    expect(busy.last).toEqual({
      type: 'ended',
      reason: 'uRun Live failed to start: 401; Ada is mid-turn, so its agent was not restarted'
    })
  })

  it('dials the chat a call link was asked from, ahead of the call and again at pickup (item 3888)', async () => {
    // Item 3888: a link asked for in a Slack thread's chat ran its call in the Home Chat.
    const chats: (string | undefined)[] = []
    let port = 0
    const routes = createVoiceRoutes({
      bridges: new VoiceBridges(),
      listenerPort: () => port,
      startBridge: async (_botId, url, _by, _signal, chat) => {
        chats.push(chat)
        const extension = new WsClient(url)
        // The warm dial's bot leaves before pickup; the pickup dials again.
        const frame =
          chats.length === 1
            ? { type: 'ended', reason: 'uRun Live failed to start: 401' }
            : { type: 'ready', sessionId: 's-2' }
        extension.on('open', () => extension.send(JSON.stringify(frame)))
        return chat ?? 'home-chat'
      },
      setComputer: async () => {},
      // Mid-turn: the warm dial is not retried, so it fails before pickup.
      restartAgent: async () => false,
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
    const warm = await routes.prewarm('c1', 'bot-1', 'thread-chat')
    if (warm.status !== 202) {
      throw new Error(warm.body.error)
    }
    await expect.poll(() => chats).toEqual(['thread-chat'])
    const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
      headers: { origin: 'https://admin.urun.sh' }
    })
    const ready = Promise.withResolvers<void>()
    browser.on('message', (data) => {
      if (JSON.parse(String(data)).type === 'ready') {
        ready.resolve()
      }
    })
    browser.on('open', () =>
      browser.send(
        JSON.stringify({ type: 'start', grant: 'c1', botId: 'bot-1', warmId: warm.body.warmId })
      )
    )
    await ready.promise
    expect(chats).toEqual(['thread-chat', 'thread-chat'])
    browser.terminate()
    routes.close()
    server.close()
  })

  it('keeps a quiet call up while the caller answers pings, and hangs up the bot once it stops', async () => {
    const { browser, bot, close } = await liveCall()
    let botOpen = true
    const botClosed = new Promise<void>((resolve) =>
      bot.on('close', () => {
        botOpen = false
        resolve()
      })
    )
    // Five answered pings span more than the three-miss limit.
    const pinged = Promise.withResolvers<void>()
    let pings = 0
    browser.on('ping', () => ++pings === 5 && pinged.resolve())
    await pinged.promise
    expect(botOpen).toBe(true)
    // A phone that vanished stops reading its socket, so no pong comes back.
    browser.pause()
    await botClosed
    close()
  })

  it('turns computer use on with the bot share state, and off when the bot leg drops', async () => {
    const { browser, bot, close, computer } = await liveCall()
    const ended = new Promise<unknown>((resolve) =>
      browser.on('message', (data) => {
        const frame = JSON.parse(String(data))
        if (frame.type === 'ended') {
          resolve(frame)
        }
      })
    )
    bot.send(JSON.stringify({ type: 'share', browser: false, computer: true }))
    await expect.poll(() => computer).toEqual([['chat-1', true]])
    bot.close(1011, 'boom')
    expect(await ended).toEqual({
      type: 'ended',
      reason: "Ada's agent left the call (code 1011 boom)"
    })
    await expect.poll(() => computer).toEqual([
      ['chat-1', true],
      ['chat-1', false]
    ])
    close()
  })

  it('holds the chat running the bridge as a live call host until the bot leg closes', async () => {
    const { bot, close } = await liveCall()
    expect(hostsLiveCall('chat-1')).toBe(true)
    bot.close()
    await expect.poll(() => hostsLiveCall('chat-1')).toBe(false)
    close()
  })

  it('joins a bot whose chat took the bridge command after the token would have expired', async () => {
    // The chat hands its agent the command a minute after the dial; the token's 30 s start then.
    const { browser, close } = await liveCall({ queuedMs: 60_000 })
    expect(browser.readyState).toBe(WsClient.OPEN)
    close()
  })
})

/** A call to bot Ada through real sockets, live once the extension's `ready` reaches the browser. */
async function liveCall({ queuedMs = 0 }: { queuedMs?: number } = {}) {
  let port = 0
  const extension = Promise.withResolvers<WsClient>()
  const computer: [string, boolean][] = []
  let now = Date.now()
  const routes = createVoiceRoutes({
    bridges: new VoiceBridges(() => now),
    listenerPort: () => port,
    startBridge: async (_botId, url) => {
      now += queuedMs
      const socket = new WsClient(url)
      socket.on('open', () => {
        socket.send(JSON.stringify({ type: 'ready', sessionId: 's-1' }))
        extension.resolve(socket)
      })
      return 'chat-1'
    },
    setComputer: async (_botId, sessionId, on) => {
      computer.push([sessionId, on])
    },
    restartAgent: async () => true,
    admin: {
      enabled: () => true,
      verify: async () => ({ by: 'ana@urun.sh', kind: 'admin' as const }),
      origin: () => 'https://admin.urun.sh',
      bots: () => [{ id: 'bot-1', name: 'Ada' }]
    },
    keepaliveMs: 50
  })
  const server = createServer()
  server.on('upgrade', (request, socket, head) => routes.upgrade(request, socket, head))
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  port = (server.address() as AddressInfo).port
  const browser = new WsClient(`ws://127.0.0.1:${port}/voice/call`, {
    headers: { origin: 'https://admin.urun.sh' }
  })
  const ready = Promise.withResolvers<void>()
  browser.on('message', (data) => {
    if (JSON.parse(String(data)).type === 'ready') {
      ready.resolve()
    }
  })
  browser.on('open', () =>
    browser.send(JSON.stringify({ type: 'start', grant: 'g', botId: 'bot-1' }))
  )
  await ready.promise
  const bot = await extension.promise
  const close = (): void => {
    browser.terminate()
    routes.close()
    server.close()
  }
  return { browser, bot, close, computer }
}
