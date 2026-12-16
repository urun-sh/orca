// The machine-facing connector API, wire-compatible with connector.orca.dev for what a Slack bot
// needs: hello, poll, acks, events, replies, a bot's own posts, and the actions route's Slack verbs.
// Anything else answers 404, which the machine reads as an older cloud without it.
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
  type ConnectorActionResponse
} from '@orca-cloud/connector-contract'
import { Hono, type Context } from 'hono'
import type { z } from 'zod'
import { connectorBotOf } from './connector-machine-state.js'
import type { ConnectorSlackOutbound } from './connector-slack-outbound.js'
import type { ConnectorTokenVerifier } from './connector-token.js'
import type { DropinStore } from './dropin-store.js'
import type { PollWaiters } from './poll-waiters.js'
import type { SlackAppRegistry } from './slack-app-registry.js'
import { slackAction } from './slack-actions.js'
import type { SlackPostQueue } from './slack-post-queue.js'
import type { SlackCall } from './slack-web-api.js'

// What this drop-in takes beyond the contract; replies.outbox stays off, so answers come through /replies.
const HELLO_FEATURES = ['actions']

type Machine = { account: string; machine: string }
type Env = { Variables: { machine: Machine } }

export type ConnectorRouteDeps = {
  store: DropinStore
  verify: ConnectorTokenVerifier
  waiters: PollWaiters
  outbound: ConnectorSlackOutbound
  posts: SlackPostQueue
  apps: SlackAppRegistry
  call: SlackCall
  now?: () => number
  pollHoldMs?: number
}

export function createConnectorRoutes(deps: ConnectorRouteDeps): Hono<Env> {
  const { store, verify, waiters, outbound } = deps
  const now = deps.now ?? Date.now
  const pollHoldMs = deps.pollHoldMs ?? CONNECTOR_LIMITS.initialPollHoldMs
  const app = new Hono<Env>()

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
    const hello = await parse(c, ConnectorHelloRequestSchema)
    if (!hello) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    const helloRev = store.nextHelloRev(now())
    store.saveHello(machine, helloRev, hello.bots ? hello.bots.map(connectorBotOf) : null)
    console.log(JSON.stringify({ event: 'hello', machine, helloRev, bots: hello.bots?.map((bot) => bot.name) ?? null }))
    return c.json({ helloRev, features: HELLO_FEATURES })
  })

  app.post(CONNECTOR_PATHS.poll, async (c) => {
    const poll = await parse(c, ConnectorPollRequestSchema)
    if (!poll) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    if (store.hello(machine)?.rev !== poll.helloRev) return c.json({ error: 'hello_required' }, 409)
    store.markPolled(machine, now())
    const unsettled = store.takeUnsettled(machine, poll.helloRev)
    let leased = store.leaseDeliveries(machine, now(), CONNECTOR_LIMITS.leaseMs, CONNECTOR_LIMITS.maxDeliveriesPerPoll)
    if (leased.length === 0 && !unsettled?.length && !store.hasDeliverable(machine, now())) {
      await waiters.wait(machine, pollHoldMs, c.req.raw.signal)
      if (c.req.raw.signal.aborted || store.hello(machine)?.rev !== poll.helloRev) {
        return c.json({ error: 'hello_required' }, 409)
      }
      leased = store.leaseDeliveries(machine, now(), CONNECTOR_LIMITS.leaseMs, CONNECTOR_LIMITS.maxDeliveriesPerPoll)
    }
    return c.json({
      v: 1,
      serverNow: now(),
      holdMs: pollHoldMs,
      deliveries: leased.map((delivery) => ({ ...delivery.body, seq: delivery.seq })),
      ...(unsettled
        ? { unsettled: unsettled.map((row) => ({ deliveryId: row.deliveryId, conversation: { source: 'slack', externalId: row.externalId } })) }
        : {})
    })
  })

  app.post(CONNECTOR_PATHS.acks, async (c) => {
    const acks = await parse(c, ConnectorAcksRequestSchema)
    if (!acks) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    if (store.hello(machine)?.rev !== acks.helloRev) return c.json({ error: 'hello_required' }, 409)
    for (const ack of acks.acks) {
      if (ack.step === 'received') {
        const delivery = store.ackReceived(machine, ack.deliveryId)
        if (delivery) void outbound.onReceived(delivery).catch(logFailure('reaction_failed'))
        continue
      }
      const delivery = store.ackDone(machine, ack.deliveryId, ack.result)
      if (delivery) void outbound.onDone(delivery, ack.result).catch(logFailure('settle_note_failed'))
    }
    return c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.events, async (c) => {
    const batch = await parse(c, ConnectorEventsRequestSchema)
    if (!batch) return c.json({ error: 'invalid_request' }, 400)
    const { machine } = c.get('machine')
    if (store.hello(machine)?.rev !== batch.helloRev) return c.json({ error: 'hello_required' }, 409)
    if (store.advanceEventSeq(machine, batch.helloRev, batch.seq)) {
      for (const event of batch.events) {
        await outbound.onEvent(event).catch(logFailure('event_post_failed'))
      }
    }
    return c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.replies, async (c) => {
    const reply = await parse(c, ConnectorReplyRequestSchema)
    if (!reply) return c.json({ error: 'invalid_request' }, 400)
    const notes = reply.review?.comments.map((note) => `• ${note.path}:${note.line} ${note.body}`) ?? []
    const text = [reply.text, ...notes].join('\n')
    const state = await outbound.postInConversation(reply.conversation.externalId, `reply:${reply.replyId}`, text)
    if (!state) return c.json({ error: 'not_found' }, 404)
    if (state.state === 'failed') return c.json({ error: 'post_failed' }, 409)
    return c.json(state.state === 'sent' && state.messageTs ? { status: 'posted', messageId: state.messageTs } : { status: 'queued' })
  })

  app.post(`${CONNECTOR_PATHS.bots}/:botId/posts`, async (c) => {
    const post = await parse(c, ConnectorBotPostRequestSchema)
    if (!post) return c.json({ error: 'invalid_request' }, 400)
    const botId = c.req.param('botId')
    const slackApp = deps.apps.appForBot(store, botId)
    if (!slackApp) return c.json({ error: 'not_found' }, 404)
    const state = await deps.posts.post({ key: `botpost:${botId}:${post.postId}`, appId: slackApp.appId, channel: post.channelId, threadTs: '', text: post.text })
    return state.state === 'failed' ? c.json({ error: 'post_failed' }, 409) : c.body(null, 204)
  })

  app.post(CONNECTOR_PATHS.actions, async (c) => {
    const action = await parse(c, ConnectorActionRequestSchema)
    if (!action) return c.json({ error: 'invalid_request' }, 400)
    return c.json(await answerAction(deps, action))
  })

  app.all('/v1/connector/*', (c) => c.json({ error: 'not_found' }, 404))
  return app
}

async function answerAction(deps: ConnectorRouteDeps, action: ConnectorActionRequest): Promise<ConnectorActionResponse> {
  const slackApp = deps.apps.appForBot(deps.store, action.botId)
  const identity = slackApp ? deps.apps.identity(slackApp.appId) : null
  if (!slackApp || !identity) {
    return { ok: false, refusal: 'not_connected', message: 'This bot has no Slack app on the self-hosted connector.' }
  }
  return slackAction({ ...deps, slackApp, identity }, action)
}

async function parse<T extends z.ZodType>(c: Context, schema: T): Promise<z.infer<T> | null> {
  const body: unknown = await c.req.json().catch(() => undefined)
  const parsed = schema.safeParse(body)
  if (!parsed.success) {
    console.warn(JSON.stringify({ event: 'invalid_request', path: c.req.path, issues: parsed.error.issues.slice(0, 3) }))
    return null
  }
  return parsed.data
}

function logFailure(event: string): (error: unknown) => void {
  return (error) => console.error(JSON.stringify({ event, error: String(error) }))
}
