// The admin.urun.sh Talk page's call socket, the bot's bridge back into it, and the panel's bot list,
// served on the runtime's own listener (the call itself runs in the bot's omp, via urun-live).
//   WS   /voice/call                the browser: admin Origin, then {type:'start',grant,botId}
//   WS   /voice/bridge/<token>      the bot's urun-live extension, direct loopback only, token once
//   GET  /voice/admin/bots          admin grant: the bots here
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { z } from 'zod'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { VOICE_BRIDGE_PATH_PREFIX, type VoiceBridges } from './voice-bridge'
import { keepAlive, parseBridgeFrame, watchLiveCall } from './voice-call-liveness'

// 1 s of 24 kHz PCM16 is 48 KB; the page sends ~100 ms frames.
const VOICE_MAX_FRAME_BYTES = 256 * 1024
const START_TIMEOUT_MS = 10_000
const CALL_PATH = '/voice/call'
const StartFrame = z.object({ type: z.literal('start'), grant: z.string(), botId: z.string() })

export type VoiceRoutesDeps = {
  bridges: VoiceBridges
  /** The runtime listener's port, which the extension dials on loopback; null while unknown. */
  listenerPort: () => number | null
  /** Asks the bot's chat to run `/urun-live bridge <url> <by>`; rejects when the chat refuses. */
  startBridge: (botId: string, url: string, by: string) => Promise<void>
  /** Stops the bot chat's agent unless it is mid-turn, so the next bridge command starts one with
   *  the extensions on disk now; false when it was left running. */
  restartAgent: (botId: string) => Promise<boolean>
  admin: {
    /** Off until this host has a bearer to ask the admin panel about grants. */
    enabled: () => boolean
    /** Whom the admin panel says a grant names; null for no one. */
    verify: (grant: string) => Promise<string | null>
    origin: () => string
    bots: () => { id: string; name: string }[]
  }
  /** Ping interval on the caller's socket; tests shorten it. */
  keepaliveMs?: number
}

function pathOf(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://voice').pathname
}

function parseStart(data: RawData, isBinary: boolean): z.infer<typeof StartFrame> | null {
  if (isBinary) {
    return null
  }
  try {
    return StartFrame.safeParse(JSON.parse(String(data))).data ?? null
  } catch {
    return null
  }
}

function json(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers
  })
  response.end(JSON.stringify(body))
}

function refuseUpgrade(socket: Duplex, status: string): void {
  socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
  socket.destroy()
}

/** The browser's first frame, or null when it is not a start frame or does not come in time. */
function firstFrame(ws: WebSocket): Promise<z.infer<typeof StartFrame> | null> {
  const { promise, resolve } = Promise.withResolvers<z.infer<typeof StartFrame> | null>()
  const timer = setTimeout(() => resolve(null), START_TIMEOUT_MS)
  const onClose = (): void => resolve(null)
  ws.once('message', (data, isBinary) => resolve(parseStart(data, isBinary)))
  ws.once('close', onClose)
  return promise.finally(() => {
    clearTimeout(timer)
    ws.off('close', onClose)
  })
}

/** Frames verbatim both ways; either side closing or failing closes the other. */
function pipe(browser: WebSocket, bridge: WebSocket): void {
  const forward = (from: WebSocket, to: WebSocket): void => {
    from.on('message', (data, isBinary) => {
      if (to.readyState === to.OPEN) {
        to.send(data, { binary: isBinary })
      }
    })
    from.on('close', () => to.close(1000))
    from.on('error', () => to.terminate())
  }
  forward(browser, bridge)
  forward(bridge, browser)
}

/** Whether the bridge started a live session: null once it does (statuses and that first frame
 *  reach the browser), else why not. The browser hanging up ends the wait. */
function liveStarted(peer: WebSocket, browser: WebSocket): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>()
  const onMessage = (data: RawData, isBinary: boolean): void => {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type === 'ended') {
      resolve(typeof frame.reason === 'string' ? frame.reason : 'the bot ended the call')
      return
    }
    if (browser.readyState === browser.OPEN) {
      browser.send(data, { binary: isBinary })
    }
    if (frame?.type !== 'status') {
      resolve(null)
    }
  }
  const onPeerClose = (): void => resolve('the bot left the call before it started')
  const onBrowserClose = (): void => peer.close(1000)
  peer.on('message', onMessage)
  peer.once('close', onPeerClose)
  browser.once('close', onBrowserClose)
  return promise.finally(() => {
    peer.off('message', onMessage)
    peer.off('close', onPeerClose)
    browser.off('close', onBrowserClose)
  })
}

export function createVoiceRoutes(deps: VoiceRoutesDeps): WebSocketTransportRoutes {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: VOICE_MAX_FRAME_BYTES })

  const admin = (request: IncomingMessage, response: ServerResponse, path: string): boolean => {
    if (!deps.admin.enabled()) {
      return false
    }
    const cors = {
      'Access-Control-Allow-Origin': deps.admin.origin(),
      'Access-Control-Allow-Headers': 'authorization, content-type',
      'Access-Control-Allow-Methods': 'GET',
      // The panel is a public site and this host a tailnet (private) address.
      'Access-Control-Allow-Private-Network': 'true',
      Vary: 'Origin'
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, cors)
      response.end()
      return true
    }
    void answerAdmin(request, response, path, cors)
    return true
  }

  const answerAdmin = async (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    cors: Record<string, string>
  ): Promise<void> => {
    const grant = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''
    const by = await deps.admin.verify(grant)
    if (!by) {
      json(response, 401, { error: 'unauthorized' }, cors)
      return
    }
    if (path !== '/voice/admin/bots' || request.method !== 'GET') {
      json(response, 404, { error: 'not_found' }, cors)
      return
    }
    json(response, 200, { bots: deps.admin.bots() }, cors)
  }

  const request = (request: IncomingMessage, response: ServerResponse): boolean => {
    const path = pathOf(request)
    return path.startsWith('/voice/admin/') ? admin(request, response, path) : false
  }

  const call = async (ws: WebSocket): Promise<void> => {
    // Mic audio may arrive before the bridge is up; until then it is dropped.
    ws.on('error', () => ws.terminate())
    keepAlive(ws, deps.keepaliveMs)
    const openedAt = Date.now()
    let label = 'call'
    const send = (frame: object): void => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(frame))
      }
    }
    const end = (reason: string): void => {
      console.warn(`[voice] ${label} ended before it went live: ${reason}`)
      send({ type: 'ended', reason })
      ws.close(1000)
    }
    const start = await firstFrame(ws)
    if (!start) {
      end('expected a start frame within 10 s')
      return
    }
    const by = await deps.admin.verify(start.grant)
    if (!by) {
      end('the admin panel did not accept this grant')
      return
    }
    const bot = deps.admin.bots().find((entry) => entry.id === start.botId)
    if (!bot) {
      end('no such bot on this Orca')
      return
    }
    label = `call to ${bot.name} by ${by}`
    const port = deps.listenerPort()
    if (port === null) {
      end('this Orca does not know its listener port')
      return
    }
    const join = async (): Promise<{ peer: WebSocket } | { failed: string; retry: boolean }> => {
      const bridge = deps.bridges.mint()
      ws.once('close', bridge.cancel)
      try {
        await deps.startBridge(bot.id, `ws://127.0.0.1:${port}/voice/bridge/${bridge.token}`, by)
      } catch (error) {
        bridge.cancel()
        ws.off('close', bridge.cancel)
        return { failed: error instanceof Error ? error.message : String(error), retry: false }
      }
      send({ type: 'status', text: `waiting for ${bot.name} to join` })
      const peer = await bridge.paired
      ws.off('close', bridge.cancel)
      if (!peer) {
        return { failed: `${bot.name} did not join the call within 30 s`, retry: true }
      }
      const failed = await liveStarted(peer, ws)
      return failed === null ? { peer } : { failed, retry: true }
    }
    send({ type: 'status', text: `calling ${bot.name}…` })
    let joined = await join()
    // An agent launched before urun-live changed runs the old extension; a fresh one loads the new.
    if ('failed' in joined && joined.retry && ws.readyState === ws.OPEN) {
      if (!(await deps.restartAgent(bot.id))) {
        end(`${joined.failed}; ${bot.name} is mid-turn, so its agent was not restarted`)
        return
      }
      console.warn(`[voice] ${label}: ${joined.failed}; restarted the agent`)
      send({ type: 'status', text: `restarted ${bot.name}'s agent; calling again…` })
      joined = await join()
    }
    if ('failed' in joined) {
      end(joined.failed)
      return
    }
    if (ws.readyState !== ws.OPEN) {
      console.warn(`[voice] ${label}: the caller hung up before it went live`)
      joined.peer.close(1000)
      return
    }
    const liveAt = Date.now()
    console.warn(`[voice] ${label} live after ${liveAt - openedAt} ms`)
    watchLiveCall({ label, botName: bot.name, liveAt }, ws, joined.peer)
    pipe(ws, joined.peer)
  }

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const path = pathOf(request)
    if (path.startsWith(VOICE_BRIDGE_PATH_PREFIX)) {
      const pair = deps.bridges.claim(request)
      if (!pair) {
        refuseUpgrade(socket, '404 Not Found')
        return true
      }
      sockets.handleUpgrade(request, socket, head, pair)
      return true
    }
    if (path !== CALL_PATH) {
      return false
    }
    if (!deps.admin.enabled()) {
      refuseUpgrade(socket, '410 Gone')
      return true
    }
    if (request.headers.origin !== deps.admin.origin()) {
      refuseUpgrade(socket, '403 Forbidden')
      return true
    }
    sockets.handleUpgrade(request, socket, head, (ws) => void call(ws))
    return true
  }

  return {
    request,
    upgrade,
    close: () => {
      for (const ws of sockets.clients) {
        ws.terminate()
      }
      sockets.close()
    }
  }
}
