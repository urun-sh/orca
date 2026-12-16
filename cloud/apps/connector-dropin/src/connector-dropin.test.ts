import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ConnectorActionResponseSchema,
  ConnectorHelloResponseSchema,
  ConnectorPollResponseSchema,
  ConnectorReplyResponseSchema
} from '@orca-cloud/connector-contract'
import { exportJWK, generateKeyPair, SignJWT, createLocalJWKSet } from 'jose'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createConnectorDropin, type ConnectorDropin } from './app.js'
import { createConnectorTokenVerifier } from './connector-token.js'
import type { DropinConfig } from './dropin-config.js'
import type { SlackCall, SlackCallResult } from './slack-web-api.js'

const APP_ID = 'A0CN3BWBE6N'
const BOT_USER = 'UBOT'
const OWNER = 'UOWNER'
const HELLO = {
  v: 1,
  contract: 1,
  hostName: 'surface',
  platform: 'linux',
  runtime: 'serve',
  orcaVersion: '1.4.284',
  promptKinds: [],
  features: ['reply'],
  sources: ['slack'],
  bots: [{ id: 'bot-ceo', name: 'CEO', agent: 'omp', members: [], paused: false }]
}

let dir: string
let dropins: ConnectorDropin[] = []

afterEach(() => {
  for (const dropin of dropins) dropin.stop()
  dropins = []
  rmSync(dir, { recursive: true, force: true })
})

function slackFake(postResults: SlackCallResult[] = []) {
  const calls: { method: string; body: Record<string, unknown> }[] = []
  const call: SlackCall = async (method, _token, body) => {
    calls.push({ method, body })
    if (method === 'auth.test') return { ok: true, data: { user_id: BOT_USER, team_id: 'T1', team: 'urun' } }
    if (method === 'chat.postMessage') return postResults.shift() ?? { ok: true, data: { ts: `17000.${calls.length}` } }
    if (method === 'apps.connections.open') return { ok: false, error: 'not_in_test', retryAfterMs: 3_600_000 }
    return { ok: true, data: {} }
  }
  return { calls, call }
}

async function startDropin(call: SlackCall, now: () => number = Date.now, upstream?: typeof fetch): Promise<ConnectorDropin> {
  const config: DropinConfig = {
    port: 0,
    tls: null,
    dbPath: join(dir, 'dropin.sqlite'),
    jwksUrl: 'https://login.test/.well-known/jwks.json',
    tokenIssuer: undefined,
    tokenAudience: undefined,
    allowedAccounts: ['acct'],
    ownerSlackUsers: [OWNER],
    slackApps: [{ appId: APP_ID, botToken: 'xoxb-test', appToken: 'xapp-test', bot: 'ceo' }],
    stallMs: 60_000,
    upstreamUrl: upstream ? 'https://connector.test' : null
  }
  const dropin = createConnectorDropin(config, {
    call,
    now,
    pollHoldMs: 50,
    ...(upstream ? { fetch: upstream } : {}),
    verify: async (token) => (token === 'good' ? { ok: true, account: 'acct', machine: 'acct:m1' } : { ok: false, code: 'signature' })
  })
  dropins.push(dropin)
  dropin.start()
  await vi.waitFor(() => expect(dropin.apps.identity(APP_ID)).not.toBeNull())
  return dropin
}

const machineCall = (dropin: ConnectorDropin, method: string, path: string, body: unknown) =>
  dropin.app.request(path, {
    method,
    headers: { authorization: 'Bearer good', 'content-type': 'application/json' },
    body: JSON.stringify(body)
  })
const placeOf = (botId: string) => Buffer.from(JSON.stringify(['bot', botId])).toString('base64url')

// Every answer is read with the schema the machine reads it with, so a wire drift fails here.
describe('connector drop-in', () => {
  it('turns a mention into one start for the hosting machine and posts its reply once in that thread', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dropin-'))
    const slack = slackFake()
    const dropin = await startDropin(slack.call)
    const hello = ConnectorHelloResponseSchema.parse(await (await machineCall(dropin, 'PUT', '/v1/connector/hello', HELLO)).json())

    const mention = { type: 'app_mention', user: OWNER, channel: 'C1', ts: '1700.0001', text: `<@${BOT_USER}> ship it` }
    // Slack sends a mention twice (app_mention and message) and may redeliver either.
    await dropin.intake.onEvents(dropin.apps.apps[0]!, { event: mention })
    await dropin.intake.onEvents(dropin.apps.apps[0]!, { event: { ...mention, type: 'message', channel_type: 'channel' } })

    const poll = ConnectorPollResponseSchema.parse(
      await (await machineCall(dropin, 'POST', '/v1/connector/poll', { v: 1, helloRev: hello.helloRev })).json()
    )
    expect(poll.unsettled).toEqual([])
    expect(poll.deliveries).toHaveLength(1)
    const [start] = poll.deliveries
    expect(start).toMatchObject({ kind: 'start', prompt: 'ship it', asker: { role: 'owner', messageRef: 'slack:T1:C1::1700.0001' } })
    const capabilities = ConnectorActionResponseSchema.parse(
      await (await machineCall(dropin, 'POST', '/v1/connector/actions', { v: 1, botId: 'bot-ceo', verb: 'capabilities', args: {} })).json()
    )
    expect(capabilities.ok).toBe(true)

    const reply = { v: 1, replyId: 'r1', conversation: { source: 'slack', externalId: start!.conversation.externalId }, turnId: 1, text: 'shipped' }
    const first = ConnectorReplyResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/replies', reply)).json())
    const again = ConnectorReplyResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/replies', reply)).json())
    expect(first).toEqual(again)
    expect(first).toMatchObject({ status: 'posted' })
    const posted = slack.calls.filter((entry) => entry.method === 'chat.postMessage')
    expect(posted).toEqual([{ method: 'chat.postMessage', body: expect.objectContaining({ channel: 'C1', thread_ts: '1700.0001', text: 'shipped' }) }])
  })

  it('keeps a post Slack will not take yet across a restart, fails health while it waits, and sends it once later', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dropin-'))
    let clock = 1_000_000
    const busy: SlackCallResult = { ok: false, error: 'ratelimited', retryAfterMs: 30_000 }
    const first = slackFake([busy, busy])
    const before = await startDropin(first.call, () => clock)
    const answer = await machineCall(before, 'POST', '/v1/connector/bots/bot-ceo/posts', { v: 1, postId: 'p1', channelId: 'C9', text: 'daily' })
    expect(answer.status).toBe(404)
    await machineCall(before, 'PUT', '/v1/connector/hello', HELLO)
    expect((await machineCall(before, 'POST', '/v1/connector/bots/bot-ceo/posts', { v: 1, postId: 'p1', channelId: 'C9', text: 'daily' })).status).toBe(204)
    clock += 120_000
    expect((await before.app.request('/healthz')).status).toBe(503)
    before.stop()
    dropins = []

    const second = slackFake()
    const after = await startDropin(second.call, () => clock)
    await after.posts.drain()
    await after.posts.drain()
    expect(second.calls.filter((entry) => entry.method === 'chat.postMessage')).toEqual([
      { method: 'chat.postMessage', body: expect.objectContaining({ channel: 'C9', text: 'daily' }) }
    ])
    expect((await after.app.request('/healthz')).status).toBe(200)
  })

  it('refuses a validly signed token for an Orca account it does not serve', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dropin-'))
    const { privateKey, publicKey } = await generateKeyPair('ES256')
    const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: 'k1', alg: 'ES256' }] })
    const verify = createConnectorTokenVerifier({ keys, jwksUrl: 'https://unused', issuer: undefined, audience: undefined, allowedAccounts: ['acct'] })
    const sign = (sub: string) =>
      new SignJWT({ mid: 'machine-1' }).setProtectedHeader({ alg: 'ES256', kid: 'k1' }).setSubject(sub).setExpirationTime('5m').sign(privateKey)
    expect(await verify(await sign('acct'))).toEqual({ ok: true, account: 'acct', machine: 'acct:machine-1' })
    expect(await verify(await sign('someone-else'))).toEqual({ ok: false, code: 'account', account: 'someone-else' })
  })

  it('passes a bot without tokens here through to the upstream cloud and keeps the seeded bot local', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dropin-'))
    const slack = slackFake()
    const received: { method: string; path: string; body: unknown }[] = []
    const upstreamPoll = Promise.withResolvers<unknown>()
    let polls = 0
    const upstream: typeof fetch = async (input, init) => {
      const path = new URL(String(input)).pathname
      const body: unknown = init?.body ? JSON.parse(String(init.body)) : undefined
      if (path !== '/v1/connector/poll') received.push({ method: init?.method ?? 'GET', path, body })
      if (path === '/v1/connector/hello') return Response.json({ helloRev: 900, features: ['actions', 'review', 'replies.outbox', 'bots.pages'] })
      if (path === '/v1/connector/poll') {
        expect(body).toEqual({ v: 1, helloRev: 900 })
        // One answer, then held until the drop-in stops.
        if (polls++ === 0) return Response.json(await upstreamPoll.promise)
        const { promise, reject } = Promise.withResolvers<Response>()
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        return promise
      }
      if (path === '/v1/connector/replies') return Response.json({ status: 'posted', messageId: 'upstream.1' })
      if (path === '/v1/connector/actions') return Response.json({ ok: false, refusal: 'not_connected', message: 'from upstream' })
      return new Response(null, { status: 204 })
    }
    const dropin = await startDropin(slack.call, Date.now, upstream)
    const twoBots = { ...HELLO, bots: [...HELLO.bots, { id: 'bot-growth', name: 'Growth', agent: 'omp', members: [], paused: false }] }
    const hello = ConnectorHelloResponseSchema.parse(await (await machineCall(dropin, 'PUT', '/v1/connector/hello', twoBots)).json())
    expect(received).toEqual([{ method: 'PUT', path: '/v1/connector/hello', body: twoBots }])
    expect(hello.features).toEqual(['actions', 'review'])

    await dropin.intake.onEvents(dropin.apps.apps[0]!, { event: { type: 'app_mention', user: OWNER, channel: 'C1', ts: '1700.0001', text: `<@${BOT_USER}> ship it` } })
    const pollAt = async () =>
      ConnectorPollResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/poll', { v: 1, helloRev: hello.helloRev })).json())
    const [local] = (await pollAt()).deliveries
    expect(local).toMatchObject({ kind: 'start', placeId: placeOf('bot-ceo') })
    const passed = { ...local!, deliveryId: 'up-1', placeId: placeOf('bot-growth'), conversation: { source: 'slack', externalId: 'up-conv' } }
    upstreamPoll.resolve({ v: 1, serverNow: Date.now(), holdMs: 0, deliveries: [passed] })
    await vi.waitFor(async () => expect((await pollAt()).deliveries).toEqual([expect.objectContaining({ deliveryId: 'up-1', placeId: placeOf('bot-growth') })]))

    received.length = 0
    const acks = { v: 1, helloRev: hello.helloRev, acks: [{ deliveryId: local!.deliveryId, step: 'received' }, { deliveryId: 'up-1', step: 'received' }] }
    expect((await machineCall(dropin, 'POST', '/v1/connector/acks', acks)).status).toBe(204)
    const unlinked = (externalId: string) => ({ kind: 'unlinked', conversation: { source: 'slack', externalId }, paneKey: 'pane-1' })
    const events = { v: 1, helloRev: hello.helloRev, seq: 0, events: [unlinked(local!.conversation.externalId), unlinked('up-conv')] }
    expect((await machineCall(dropin, 'POST', '/v1/connector/events', events)).status).toBe(204)
    const reply = (externalId: string) => ({ v: 1, replyId: `r-${externalId}`, conversation: { source: 'slack', externalId }, turnId: 1, text: 'done' })
    const theirReply = ConnectorReplyResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/replies', reply('up-conv'))).json())
    const ourReply = ConnectorReplyResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/replies', reply(local!.conversation.externalId))).json())
    const action = (botId: string) => ({ v: 1, botId, verb: 'capabilities', args: {} })
    const theirAction = ConnectorActionResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/actions', action('bot-growth'))).json())
    const ourAction = ConnectorActionResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/actions', action('bot-ceo'))).json())

    // The upstream sees only the passed-through bot's side, under its own helloRev.
    expect(received).toEqual([
      { method: 'POST', path: '/v1/connector/acks', body: { ...acks, helloRev: 900, acks: [acks.acks[1]] } },
      { method: 'POST', path: '/v1/connector/events', body: { ...events, helloRev: 900, events: [events.events[1]] } },
      { method: 'POST', path: '/v1/connector/replies', body: reply('up-conv') },
      { method: 'POST', path: '/v1/connector/actions', body: action('bot-growth') }
    ])
    expect(theirReply).toEqual({ status: 'posted', messageId: 'upstream.1' })
    expect(theirAction).toMatchObject({ ok: false, message: 'from upstream' })
    expect(ourReply).toMatchObject({ status: 'posted' })
    expect(ourAction.ok).toBe(true)
    expect(slack.calls.filter((entry) => entry.method === 'chat.postMessage')).toEqual([
      { method: 'chat.postMessage', body: expect.objectContaining({ channel: 'C1', thread_ts: '1700.0001', text: 'done' }) }
    ])
  })

  it('serves the seeded bot while the upstream cloud is unreachable', async () => {
    dir = mkdtempSync(join(tmpdir(), 'dropin-'))
    const dropin = await startDropin(slackFake().call, Date.now, async () => {
      throw new Error('connect ECONNREFUSED')
    })
    const hello = ConnectorHelloResponseSchema.parse(await (await machineCall(dropin, 'PUT', '/v1/connector/hello', HELLO)).json())
    expect(hello.features).toEqual(['actions'])
    await dropin.intake.onEvents(dropin.apps.apps[0]!, { event: { type: 'app_mention', user: OWNER, channel: 'C1', ts: '1700.0002', text: `<@${BOT_USER}> status` } })
    const poll = ConnectorPollResponseSchema.parse(await (await machineCall(dropin, 'POST', '/v1/connector/poll', { v: 1, helloRev: hello.helloRev })).json())
    expect(poll.deliveries).toEqual([expect.objectContaining({ kind: 'start', placeId: placeOf('bot-ceo') })])
  })
})
