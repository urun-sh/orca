// The admin.urun.sh Talk page's call socket, the bot's bridge back into it, and the panel's bot list,
// served on the runtime's own listener (the call itself runs in the bot's omp, via urun-live).
//   WS   /voice/call                the browser: admin Origin, then {type:'start',grant,botId,warmId?,rtc?,screen?}
//   WS   /voice/bridge/<token>      the bot's urun-live extension, direct loopback only, token once
//   GET  /voice/admin/bots          admin grant: the bots here
//   POST /voice/prewarm             {botId}: dial the bot now; a start frame picks it up by warmId
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocketServer, type RawData, type WebSocket } from 'ws'
import { z } from 'zod'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import type { VoiceGrant } from './voice-admin-grant'
import { VOICE_BRIDGE_PATH_PREFIX } from './voice-bridge'
import { keepAlive, watchLiveCall } from './voice-call-liveness'
import { EarlyFrames, openVoiceRtcLeg, pipeCall } from './voice-call-media'
import { VoiceCallThreads, type VoiceTranscriptThread } from './voice-call-transcript'
import { dialBot, socketDialer, type VoiceDialDeps, type VoiceDialResult } from './voice-dial'
import { VOICE_WARM_TTL_MS, VoiceWarms } from './voice-prewarm'

// 1 s of 24 kHz PCM16 is 48 KB; the page sends ~100 ms frames.
const VOICE_MAX_FRAME_BYTES = 256 * 1024
const START_TIMEOUT_MS = 10_000
const PREWARM_BODY_MAX_BYTES = 4 * 1024
const CALL_PATH = '/voice/call'
const PREWARM_PATH = '/voice/prewarm'
/** The page's pick of the region nearest the caller (`lax`, `east`): the bot starts its voice session
 *  there, since the call's media goes to and from the caller. Anything else is dropped, never refused. */
const CallRegion = z
  .string()
  .regex(/^[a-z0-9-]{1,32}$/)
  .optional()
  .catch(undefined)
const StartFrame = z.object({
  type: z.literal('start'),
  grant: z.string(),
  botId: z.string(),
  warmId: z.string().optional(),
  /** The page can take the call's media over WebRTC. */
  rtc: z.boolean().optional(),
  /** The page shows the bot's shared screen: a second video track on the leg, stream id 'screen'. */
  screen: z.boolean().optional(),
  region: CallRegion
})
const PrewarmBody = z.object({ botId: z.string().min(1), region: CallRegion })

export type VoiceRoutesDeps = VoiceDialDeps & {
  /** The runtime listener's port, which the extension dials on loopback; null while unknown. */
  listenerPort: () => number | null
  admin: {
    /** Off until this host has a bearer to ask the admin panel about grants. */
    enabled: () => boolean
    /** Whom the admin panel says a grant names and what it allows; null for no one. A call grant
     *  counts only with the bot it was minted for. */
    verify: (grant: string, botId?: string) => Promise<VoiceGrant | null>
    origin: () => string
    bots: () => { id: string; name: string }[]
  }
  /** Ping interval on the caller's socket; tests shorten it. */
  keepaliveMs?: number
  warms?: VoiceWarms
}

export type VoicePrewarmAnswer =
  | { status: 202; body: { warmId: string; expiresAt: string } }
  | { status: 401 | 404 | 409 | 503; body: { error: string } }

export type VoiceRoutes = WebSocketTransportRoutes & {
  /** POST /voice/prewarm's work, also run in-process for a bot's own call link. */
  prewarm: (grant: string, botId: string, region?: string) => Promise<VoicePrewarmAnswer>
  /** Where the call a link's grant picks up posts its words: the thread the link was asked from. */
  transcriptTo: (grant: string, thread: VoiceTranscriptThread) => void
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

/** A small JSON body, or null when it is too big or not JSON. */
async function readJson(request: IncomingMessage): Promise<unknown> {
  let size = 0
  const chunks: Buffer[] = []
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length
    if (size > PREWARM_BODY_MAX_BYTES) {
      return null
    }
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return null
  }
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

export function createVoiceRoutes(deps: VoiceRoutesDeps): VoiceRoutes {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: VOICE_MAX_FRAME_BYTES })
  const warms = deps.warms ?? new VoiceWarms()
  const threads = new VoiceCallThreads(VOICE_WARM_TTL_MS)

  const panel = (request: IncomingMessage, response: ServerResponse, path: string): boolean => {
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
    void answerPanel(request, response, path, cors)
    return true
  }

  const answerPanel = async (
    request: IncomingMessage,
    response: ServerResponse,
    path: string,
    cors: Record<string, string>
  ): Promise<void> => {
    const grant = /^Bearer (.+)$/.exec(request.headers.authorization ?? '')?.[1] ?? ''
    if (path === PREWARM_PATH && request.method === 'POST') {
      const body = PrewarmBody.safeParse(await readJson(request)).data
      const answer = body
        ? await prewarm(grant, body.botId, body.region)
        : { status: 404, body: { error: 'expected {botId}' } }
      json(response, answer.status, answer.body, cors)
      return
    }
    const verified = await deps.admin.verify(grant)
    if (verified?.kind !== 'admin') {
      json(response, 401, { error: 'unauthorized' }, cors)
      return
    }
    if (path !== '/voice/admin/bots' || request.method !== 'GET') {
      json(response, 404, { error: 'not_found' }, cors)
      return
    }
    json(response, 200, { bots: deps.admin.bots() }, cors)
  }

  const prewarm = async (
    grant: string,
    botId: string,
    region?: string
  ): Promise<VoicePrewarmAnswer> => {
    const verified = await deps.admin.verify(grant, botId)
    if (!verified) {
      return { status: 401, body: { error: 'unauthorized' } }
    }
    const bot = deps.admin.bots().find((entry) => entry.id === botId)
    if (!bot) {
      return { status: 404, body: { error: 'no such bot on this Orca' } }
    }
    const port = deps.listenerPort()
    if (port === null) {
      return { status: 503, body: { error: 'this Orca does not know its listener port' } }
    }
    const warm = warms.open(bot.id, grant, verified.kind === 'call')
    if (typeof warm === 'string') {
      return { status: 409, body: { error: warm } }
    }
    if (!warm.dialing) {
      const label = `warm call to ${bot.name} by ${verified.by}`
      console.warn(`[voice] ${label}: dialing`)
      warm.hold(dialBot(deps, { bot, by: verified.by, port, label, region }, warm.dialer))
    }
    return {
      status: 202,
      body: { warmId: warm.id, expiresAt: new Date(warm.expiresAt).toISOString() }
    }
  }

  const request = (request: IncomingMessage, response: ServerResponse): boolean => {
    const path = pathOf(request)
    return path === PREWARM_PATH || path.startsWith('/voice/admin/')
      ? panel(request, response, path)
      : false
  }

  const call = async (ws: WebSocket): Promise<void> => {
    // Mic audio may arrive before the bridge is up; until then it is dropped.
    ws.on('error', () => ws.terminate())
    keepAlive(ws, deps.keepaliveMs)
    const openedAt = Date.now()
    let label = 'call'
    const end = (reason: string): void => {
      console.warn(`[voice] ${label} ended before it went live: ${reason}`)
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'ended', reason }))
      }
      ws.close(1000)
    }
    const start = await firstFrame(ws)
    if (!start) {
      end('expected a start frame within 10 s')
      return
    }
    // The page answers the bot's ready at once (a click 0.4 s in), maybe before the call is piped.
    const earlyBrowser = new EarlyFrames(ws)
    const verified = await deps.admin.verify(start.grant, start.botId)
    if (!verified) {
      end('the admin panel did not accept this grant')
      return
    }
    const bot = deps.admin.bots().find((entry) => entry.id === start.botId)
    if (!bot) {
      end('no such bot on this Orca')
      return
    }
    label = `call to ${bot.name} by ${verified.by}`
    // ICE and DTLS settle while the bot dials.
    const rtcLeg = start.rtc
      ? openVoiceRtcLeg(ws, label, { screen: start.screen === true })
      : Promise.resolve(null)
    const port = deps.listenerPort()
    if (port === null) {
      end('this Orca does not know its listener port')
      return
    }
    const dialer = socketDialer(ws)
    let joined: VoiceDialResult | null = null
    if (start.warmId) {
      const claim = warms.claim(start.warmId, bot.id, start.grant)
      if ('refused' in claim && (verified.kind === 'call' || claim.refused.includes('used'))) {
        end(claim.refused)
        return
      }
      if ('warm' in claim) {
        joined = await claim.warm.attach(dialer)
        // A warm that died before pickup still proves the link: dial the bot cold.
        if ('failed' in joined) {
          console.warn(`[voice] ${label}: the warm call failed (${joined.failed}); dialing cold`)
          joined = null
        }
      }
    } else if (verified.kind === 'call') {
      end('this call link is missing its warm call id')
      return
    }
    if (!joined) {
      warms.dropBot(bot.id)
      joined = await dialBot(
        deps,
        { bot, by: verified.by, port, label, region: start.region },
        dialer
      )
    }
    if ('failed' in joined) {
      end(joined.failed)
      return
    }
    const earlyBridge = new EarlyFrames(joined.peer)
    if (ws.readyState !== ws.OPEN) {
      console.warn(`[voice] ${label}: the caller hung up before it went live`)
      joined.peer.close(1000)
      return
    }
    const liveAt = Date.now()
    console.warn(`[voice] ${label} live after ${liveAt - openedAt} ms`)
    watchLiveCall({ label, botName: bot.name, liveAt }, ws, joined.peer)
    threads.attach(start.grant, joined.peer, { label, by: verified.by, botName: bot.name })
    pipeCall({ browser: earlyBrowser, bridge: earlyBridge }, await rtcLeg)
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
    prewarm,
    transcriptTo: (grant, thread) => threads.hold(grant, thread),
    close: () => {
      warms.close()
      for (const ws of sockets.clients) {
        ws.terminate()
      }
      sockets.close()
    }
  }
}
