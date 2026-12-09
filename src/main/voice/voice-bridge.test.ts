import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import type { WebSocket } from 'ws'
import { describe, expect, it } from 'vitest'
import { VoiceBridges } from './voice-bridge'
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
    now = 30_000
    expect(bridges.claim(upgradeRequest(`/voice/bridge/${late.token}`))).toBeNull()
    await expect(late.paired).resolves.toBeNull()
  })

  it('refuses a forwarded bridge with 404 and a call from another Origin with 403', () => {
    const bridges = new VoiceBridges()
    const routes = createVoiceRoutes({
      bridges,
      listenerPort: () => 6768,
      startBridge: async () => {},
      admin: {
        enabled: () => true,
        verify: async () => 'ana@urun.sh',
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
})
