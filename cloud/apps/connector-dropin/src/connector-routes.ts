// The machine-facing connector API, wire-compatible with connector.orca.dev for what a Slack bot
// needs: hello, poll, acks, events, replies, a bot's own posts, and the actions route's Slack verbs.
// A bot whose Slack app has no tokens here, and its conversations, pass through to the upstream
// cloud, as does any other route; with no upstream those answer 404, an older cloud without them.
import {
  CONNECTOR_LIMITS,
  CONNECTOR_PATHS,
  ConnectorAcksRequestSchema,
  ConnectorActionRequestSchema,
  ConnectorBotPostRequestSchema,
  ConnectorEventsRequestSchema,
  ConnectorHelloRequestSchema,
  ConnectorPollRequestSchema,
  ConnectorReplyRequestSchema,
  type ConnectorActionRequest,
  type ConnectorActionResponse,
  type ConnectorHelloResponse
} from '@orca-cloud/connector-contract'
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { connectorBotOf } from './connector-machine-state.js'
import type { ConnectorSlackOutbound } from './connector-slack-outbound.js'
import type { ConnectorTokenVerifier } from './connector-token.js'
import type { ConnectorUpstream } from './connector-upstream.js'
import type { DropinStore } from './dropin-store.js'
import type { PollWaiters } from './poll-waiters.js'
import type { SlackAppRegistry } from './slack-app-registry.js'
import { slackAction } from './slack-actions.js'
import type { SlackPostQueue } from './slack-post-queue.js'
import type { SlackCall } from './slack-web-api.js'

// What this drop-in takes beyond the contract; replies.outbox stays off, so answers come through /replies.
const HELLO_FEATURES = ['actions']
// Upstream features this drop-in cannot honour for its own bots, so the machine never hears them:
// an outbox would send its bots' answers as events, and pages would leave its bots out of the hello.
const UPSTREAM_ONLY_FEATURES = new Set(['replies.outbox', 'bots.pages'])

type Machine = { account: string; machine: string }
type Env = { Variables: { machine: Machine } }
type Json = Record<string, unknown>

export type ConnectorRouteDeps = {
  store: DropinStore
  verify: ConnectorTokenVerifier
  waiters: PollWaiters
  outbound: ConnectorSlackOutbound
  posts: SlackPostQueue
  apps: SlackAppRegistry
  call: SlackCall
  upstream: ConnectorUpstream | null
  now?: () => number
  pollHoldMs?: number
}

export function createConnectorRoutes(deps: ConnectorRouteDeps): Hono<Env> {
  const { store, verify, waiters, outbound, upstream } = deps
  const now = deps.now ?? Date.now
  const pollHoldMs = deps.pollHoldMs ?? CONNECTOR_LIMITS.initialPollHoldMs
  const app = new Hono<Env>()
  const passThrough = async (c: Context<Env>, body?: string): Promise<Response> => {
    if (!upstream) return c.json({ error: 'not_found' }, 404)
    const url = new URL(c.req.url)
    const answer = await upstream.forward(c.req.method, url.pathname + url.search, c.req.raw.headers, body)
    if (!answer) return c.json({ error: 'upstream_unreachable' }, 502)
    const headers = new Headers()
    for (const name of ['content-type', 'retry-after']) {
      const value = answer.headers.get(name)
      if (value) headers.set(name, value)
    }
    return new Response(answer.body, { status: answer.status, headers })
  }

  app.use('/v1/connector/*', async (c, next) => {
    if (Number(c.req.header('content-length') ?? 0) > CONNECTOR_LIMITS.maxRequestBytes) {
      return c.json({ error: 'request_too_large' }, 413)
    }
    const token = /^Bearer (\S+)$/.exec(c.req.header('authorization') ?? '')?.[1]
    const checked = token ? await verify(token) : { ok: false as const, code: 'missing', account: undefined }
    if (!checked.ok) {
      console.warn(JSON.stringify({ event: 'token_refused', code: checked.code, account: checked.account, path: c.req.path }))
      return c.json({ error: 'invalid_token' }, 401)
    }
    c.set('machine', { account: checked.account, machine: checked.machine })
    await next()
  })

  app.put(CONNECTOR_PATHS.hello, async (c) => {
    const hello = await read(c, ConnectorHelloRequestSchema)
    if (!hello) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    const helloRev = store.nextHelloRev(now())
    store.saveHello(machine, helloRev, hello.value.bots ? hello.value.bots.map(connectorBotOf) : null)
    const upstreamHello = upstream ? await upstream.hello(machine, hello.text, c.req.raw.headers) : null
    console.log(
      JSON.stringify({ event: 'hello', machine, helloRev, upstreamHelloRev: upstreamHello?.helloRev ?? null, bots: hello.value.bots?.map((bot) => bot.name) ?? null })
    )
    return c.json(helloAnswer(helloRev, upstreamHello))
  })

  app.post(CONNECTOR_PATHS.poll, async (c) => {
    const poll = await read(c, ConnectorPollRequestSchema)
    if (!poll) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    const helloRequired = () => store.hello(machine)?.rev !== poll.value.helloRev || Boolean(upstream?.helloOwed(machine))
    if (helloRequired()) return c.json({ error: 'hello_required' }, 409)
    store.markPolled(machine, now())
    upstream?.heard(machine, c.req.raw.headers)
    const unsettled = store.takeUnsettled(machine, poll.value.helloRev)
    let leased = store.leaseDeliveries(machine, now(), CONNECTOR_LIMITS.leaseMs, CONNECTOR_LIMITS.maxDeliveriesPerPoll)
    if (leased.length === 0 && !unsettled?.length && !store.hasDeliverable(machine, now()) && !upstream?.has(machine)) {
      await waiters.wait(machine, pollHoldMs, c.req.raw.signal)
      if (c.req.raw.signal.aborted || helloRequired()) {
        return c.json({ error: 'hello_required' }, 409)
      }
      leased = store.leaseDeliveries(machine, now(), CONNECTOR_LIMITS.leaseMs, CONNECTOR_LIMITS.maxDeliveriesPerPoll)
    }
    const passed = upstream?.take(machine, CONNECTOR_LIMITS.maxDeliveriesPerPoll - leased.length) ?? { deliveries: [], unsettled: [] }
    const allUnsettled = [
      ...(unsettled ?? []).map((row) => ({ deliveryId: row.deliveryId, conversation: { source: 'slack', externalId: row.externalId } })),
      ...passed.unsettled
    ]
    return c.json({
      v: 1,
      serverNow: now(),
      holdMs: pollHoldMs,
      deliveries: [...leased.map((delivery) => ({ ...delivery.body, seq: delivery.seq })), ...passed.deliveries],
      ...(unsettled || allUnsettled.length ? { unsettled: allUnsettled } : {})
    })
  })

  app.post(CONNECTOR_PATHS.acks, async (c) => {
    const acks = await read(c, ConnectorAcksRequestSchema)
    if (!acks) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    if (store.hello(machine)?.rev !== acks.value.helloRev) return c.json({ error: 'hello_required' }, 409)
    const ours = acks.value.acks.map((ack) => store.delivery(ack.deliveryId)?.machine === machine)
    acks.value.acks.forEach((ack, index) => {
      if (!ours[index]) return
      if (ack.step === 'received') {
        const delivery = store.ackReceived(machine, ack.deliveryId)
        if (delivery) void outbound.onReceived(delivery).catch(logFailure('reaction_failed'))
        return
      }
      const delivery = store.ackDone(machine, ack.deliveryId, ack.result)
      if (delivery) void outbound.onDone(delivery, ack.result).catch(logFailure('settle_note_failed'))
    })
    const theirs = (acks.json.acks as unknown[]).filter((_, index) => !ours[index])
    if (upstream && theirs.length) await upstream.pass(machine, CONNECTOR_PATHS.acks, { ...acks.json, acks: theirs })
    return c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.events, async (c) => {
    const batch = await read(c, ConnectorEventsRequestSchema)
    if (!batch) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    if (store.hello(machine)?.rev !== batch.value.helloRev) return c.json({ error: 'hello_required' }, 409)
    if (store.advanceEventSeq(machine, batch.value.helloRev, batch.value.seq)) {
      for (const event of batch.value.events) {
        await outbound.onEvent(event).catch(logFailure('event_post_failed'))
      }
      const theirs = batch.value.events.flatMap((event, index) =>
        'conversation' in event && store.conversation(event.conversation.externalId) ? [] : [(batch.json.events as unknown[])[index]]
      )
      if (upstream && theirs.length) await upstream.pass(machine, CONNECTOR_PATHS.events, { ...batch.json, events: theirs })
    }
    return c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.replies, async (c) => {
    const reply = await read(c, ConnectorReplyRequestSchema)
    if (!reply) return c.json({ error: 'invalid_request' }, 400)
    if (!store.conversation(reply.value.conversation.externalId)) return passThrough(c, reply.text)
    const notes = reply.value.review?.comments.map((note) => `• ${note.path}:${note.line} ${note.body}`) ?? []
    const text = [reply.value.text, ...notes].join('\n')
    const state = await outbound.postInConversation(reply.value.conversation.externalId, `reply:${reply.value.replyId}`, text)
    if (!state) return c.json({ error: 'not_found' }, 404)
    if (state.state === 'failed') return c.json({ error: 'post_failed' }, 409)
    return c.json(state.state === 'sent' && state.messageTs ? { status: 'posted', messageId: state.messageTs } : { status: 'queued' })
  })

  app.post(`${CONNECTOR_PATHS.bots}/:botId/posts`, async (c) => {
    const post = await read(c, ConnectorBotPostRequestSchema)
    if (!post) return c.json({ error: 'invalid_request' }, 400)
    const botId = c.req.param('botId')
    const slackApp = deps.apps.appForBot(store, botId)
    if (!slackApp) return passThrough(c, post.text)
    const state = await deps.posts.post({ key: `botpost:${botId}:${post.value.postId}`, appId: slackApp.appId, channel: post.value.channelId, threadTs: '', text: post.value.text })
    return state.state === 'failed' ? c.json({ error: 'post_failed' }, 409) : c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.actions, async (c) => {
    const action = await read(c, ConnectorActionRequestSchema)
    if (!action) return c.json({ error: 'invalid_request' }, 400)
    if (upstream && !deps.apps.appForBot(store, action.value.botId)) return passThrough(c, action.text)
    return c.json(await answerAction(deps, action.value))
  })

  app.all('/v1/connector/*', async (c) => passThrough(c, ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.text()))
  return app
}

function helloAnswer(helloRev: number, upstream: ConnectorHelloResponse | null): ConnectorHelloResponse {
  const passed = (upstream?.features ?? []).filter((feature) => !UPSTREAM_ONLY_FEATURES.has(feature))
  return {
    helloRev,
    features: [...new Set([...HELLO_FEATURES, ...passed])],
    ...(upstream?.webhookTombstones ? { webhookTombstones: upstream.webhookTombstones } : {})
  }
}

async function answerAction(deps: ConnectorRouteDeps, action: ConnectorActionRequest): Promise<ConnectorActionResponse> {
  const slackApp = deps.apps.appForBot(deps.store, action.botId)
  const identity = slackApp ? deps.apps.identity(slackApp.appId) : null
  if (!slackApp || !identity) {
    return { ok: false, refusal: 'not_connected', message: 'This bot has no Slack app on the self-hosted connector.' }
  }
  return slackAction({ ...deps, slackApp, identity }, action)
}

/** The body as parsed, as sent (passed on with fields the schema strips), and as text. */
async function read<T extends z.ZodType>(c: Context, schema: T): Promise<{ value: z.infer<T>; json: Json; text: string } | null> {
  const text = await c.req.text()
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  const parsed = schema.safeParse(json)
  if (!parsed.success) {
    console.warn(JSON.stringify({ event: 'invalid_request', path: c.req.path, issues: parsed.error.issues.slice(0, 3) }))
    return null
  }
  return { value: parsed.data, json: json as Json, text }
}

function logFailure(event: string): (error: unknown) => void {
  return (error) => console.error(JSON.stringify({ event, error: String(error) }))
}
