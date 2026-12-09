// The voice page, its call socket, and the uRun admin panel's bot list and link minting, served on
// the runtime's own listener (tailnet TLS in front of it gives the page the HTTPS a mic needs).
//   GET  /voice/<token>            the page; does not spend the link
//   WS   /voice/<token>/socket     claims the link once and runs the call
//   GET  /voice/admin/bots         admin grant: the bots here
//   POST /voice/admin/links        admin grant, {botId}: a link path into that bot's Chat
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type WebSocket } from 'ws'
import { z } from 'zod'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import { connectGptLive } from './gpt-live-connection'
import { VoiceCall } from './voice-call'
import type { VoiceGrant, VoiceLinks } from './voice-links'
import { VOICE_PAGE_HEADERS, voicePage, voiceRefusedPage, voiceVideoMode } from './voice-page'

// 1 s of 24 kHz PCM16 is 48 KB; the page sends ~85 ms frames.
const VOICE_MAX_FRAME_BYTES = 256 * 1024
const MAX_ADMIN_BODY_BYTES = 4 * 1024
const PAGE_PATH = /^\/voice\/([\w-]{43})$/
const SOCKET_PATH = /^\/voice\/([\w-]{43})\/socket$/
const LinkBody = z.object({ botId: z.string() })

export type VoiceRoutesDeps = {
  links: VoiceLinks
  runTurn: (grant: VoiceGrant, request: string) => Promise<string>
  /** Read per call: the key never leaves this host, and is never logged. */
  gptLive: () => { baseUrl: string; apiKey: string } | null
  admin: {
    /** Off until this host has a bearer to ask the admin panel about grants. */
    enabled: () => boolean
    /** Whom the admin panel says a grant names; null for no one. */
    verify: (grant: string) => Promise<string | null>
    origin: () => string
    bots: () => { id: string; name: string }[]
  }
}

function pathOf(request: IncomingMessage): string {
  return new URL(request.url ?? '/', 'http://voice').pathname
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** The body as text; '' when it runs past the admin limit or the request fails. */
function readBody(request: IncomingMessage): Promise<string> {
  const { promise, resolve } = Promise.withResolvers<string>()
  let body = ''
  request.setEncoding('utf8')
  request.on('data', (chunk: string) => {
    body += chunk
    if (body.length > MAX_ADMIN_BODY_BYTES) {
      request.destroy()
    }
  })
  const settle = () => resolve(body.length > MAX_ADMIN_BODY_BYTES ? '' : body)
  request.on('end', settle)
  request.on('close', settle)
  request.on('error', settle)
  return promise
}

function json(response: ServerResponse, status: number, body: unknown, headers = {}): void {
  response.writeHead(status, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
    ...headers
  })
  response.end(JSON.stringify(body))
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
      'Access-Control-Allow-Methods': 'GET, POST',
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
    const body = readBody(request)
    const grant = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''
    const by = await deps.admin.verify(grant)
    if (!by) {
      json(response, 401, { error: 'unauthorized' }, cors)
      return
    }
    if (path === '/voice/admin/bots' && request.method === 'GET') {
      json(response, 200, { bots: deps.admin.bots() }, cors)
      return
    }
    if (path !== '/voice/admin/links' || request.method !== 'POST') {
      json(response, 404, { error: 'not_found' }, cors)
      return
    }
    const botId = LinkBody.safeParse(parseJson(await body)).data?.botId
    const bot = deps.admin.bots().find((entry) => entry.id === botId)
    if (!bot) {
      json(response, 404, { error: 'bot_not_found' }, cors)
      return
    }
    const { token, expiresAt } = deps.links.mint({
      botName: bot.name,
      target: { kind: 'chat', botId: bot.id, by }
    })
    json(response, 200, { path: `/voice/${token}`, expiresAt }, cors)
  }

  const request = (request: IncomingMessage, response: ServerResponse): boolean => {
    const path = pathOf(request)
    if (path.startsWith('/voice/admin/')) {
      return admin(request, response, path)
    }
    const token = PAGE_PATH.exec(path)?.[1]
    if (!token || request.method !== 'GET') {
      return false
    }
    const peeked = deps.links.peek(token)
    if ('refused' in peeked) {
      response.writeHead(410, VOICE_PAGE_HEADERS)
      response.end(
        voiceRefusedPage(peeked.refused === 'used' ? 'was already used' : `is ${peeked.refused}`)
      )
      return true
    }
    const url = new URL(request.url ?? '/', 'http://voice')
    response.writeHead(200, VOICE_PAGE_HEADERS)
    response.end(voicePage(peeked.grant.botName, voiceVideoMode(url.searchParams.get('video'))))
    return true
  }

  const run = async (ws: WebSocket, grant: VoiceGrant): Promise<void> => {
    const notify = (notice: object): void => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify(notice))
      }
    }
    const live = deps.gptLive()
    if (!live) {
      notify({ type: 'ended', reason: 'voice is not set up on this host (no uRun API key)' })
      ws.close(1011)
      return
    }
    let call: VoiceCall
    try {
      call = await VoiceCall.start({
        botName: grant.botName,
        connect: (options) => connectGptLive({ ...options, ...live }),
        runTurn: (text) => deps.runTurn(grant, text),
        sendAudio: (pcm) => {
          if (ws.readyState === ws.OPEN) {
            ws.send(pcm)
          }
        },
        notify: (notice) => {
          notify(notice)
          if (notice.type === 'ended') {
            ws.close(1000)
          }
        }
      })
    } catch (error) {
      notify({ type: 'ended', reason: error instanceof Error ? error.message : String(error) })
      ws.close(1011)
      return
    }
    if (ws.readyState !== ws.OPEN) {
      call.end('hung up')
      return
    }
    ws.on('message', (data, isBinary) => {
      // Default binaryType: a whole frame as one Buffer.
      if (isBinary && Buffer.isBuffer(data)) {
        call.audio(data)
      }
    })
    ws.on('close', () => call.end('hung up'))
    notify({ type: 'ready' })
  }

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer): boolean => {
    const token = SOCKET_PATH.exec(pathOf(request))?.[1]
    if (!token) {
      return false
    }
    const claimed = deps.links.claim(token)
    if ('refused' in claimed) {
      socket.end(`HTTP/1.1 410 Gone\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      return true
    }
    sockets.handleUpgrade(request, socket, head, (ws) => void run(ws, claimed.grant))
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
