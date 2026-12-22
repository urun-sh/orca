import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { ZULIP_HANDLED_FILE } from './zulip-catch-up'
import { installZulipConnector } from './zulip-connector'
import { zulipShortName } from './zulip-bot-users'
import type { ZulipMessage } from './zulip-conversation-key'

// A message sent while Orca restarted was on no event queue, so nobody ever answered it.
const BOT = 'ada00000-0000-4000-8000-000000000000'
const BOT_USER = 36
const NOW = Date.parse('2026-12-22T12:00:00Z') / 1000
type FakeZulipAnswer = Record<string, unknown>

function dm(id: number, timestamp = NOW): ZulipMessage {
  return {
    id,
    sender_id: 35,
    sender_full_name: 'Member',
    sender_email: 'member@zulip.test',
    type: 'private',
    subject: '',
    display_recipient: [
      { id: 35, full_name: 'Member' },
      { id: BOT_USER, full_name: 'Ada' }
    ],
    content: `message ${id}`,
    timestamp
  }
}

function channelMessage(id: number, content: string): ZulipMessage {
  return {
    ...dm(id),
    type: 'stream',
    stream_id: 7,
    subject: 'deploys',
    display_recipient: 'general',
    content
  }
}

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup()
  }
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('at start takes the mentions and DMs sent since the last handled message, each once', async () => {
  vi.spyOn(console, 'log').mockImplementation(() => {})
  // The 30 min window is measured from this clock.
  vi.setSystemTime(NOW * 1000)
  let received: ZulipMessage[] = [
    dm(99),
    dm(101),
    dm(102, NOW - 31 * 60),
    dm(104),
    channelMessage(105, 'no mention, in a topic Ada is not in')
  ]
  const channels = [channelMessage(103, '@**Ada** still there?')]
  let live: ZulipMessage[] = [dm(101)]
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://zulip')
    const answer = (body: FakeZulipAnswer) =>
      response.end(JSON.stringify({ result: 'success', ...body }))
    const path = url.pathname.replace('/api/v1', '')
    if (path === '/bots') {
      const username = `${zulipShortName(BOT)}-bot@zulip.test`
      answer({ bots: [{ username, full_name: 'Ada', api_key: 'key' }] })
    } else if (path === '/users') {
      answer({ members: [{ user_id: 35, email: 'member@zulip.test' }] })
    } else if (path.startsWith('/users/')) {
      answer({ user: { user_id: BOT_USER } })
    } else if (path === '/register') {
      answer({ queue_id: 'q', last_event_id: -1 })
    } else if (path === '/events') {
      // The queue also hears message 101; after that the poll just waits.
      if (live.length > 0) {
        answer({ events: live.map((message, id) => ({ id, type: 'message', message })) })
        live = []
      }
    } else if (url.searchParams.get('include_anchor') === 'false') {
      answer({ messages: [] })
    } else {
      const publicRead = url.searchParams.get('narrow')?.includes('public')
      answer({ messages: publicRead ? channels : received, found_oldest: true })
    }
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const dir = mkdtempSync(join(tmpdir(), 'orca-zulip-catch-up-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const realm = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const credentialPath = join(dir, 'zulip-bots.json')
  writeFileSync(
    credentialPath,
    // The sender is the realm's owner, who may always wake a bot.
    JSON.stringify({
      realm,
      email: 'orca@zulip.test',
      apiKey: 'key',
      owners: ['member@zulip.test']
    })
  )
  const handledPath = join(dir, ZULIP_HANDLED_FILE)
  writeFileSync(handledPath, JSON.stringify({ [realm]: 100 }))

  const started: string[] = []
  const seam = {
    watch: () => () => {},
    linkedChat: () => null,
    // An earlier process took 104 before it could save its id.
    receipts: { known: (_key: unknown, id: string) => id === `zulip:${BOT_USER}:104:start` },
    start: async (_host: unknown, _key: unknown, deliveryId: string) => {
      started.push(deliveryId)
      return { initial: { outcome: 'accepted' } }
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the connector reads only the seam, the bots and the host's ensure here.
  const runtime = {
    getExternalConversationSeam: () => seam,
    bots: { enabled: () => true, list: () => [{ id: BOT, name: 'Ada', agent: 'claude' }] },
    listAutomations: () => [],
    onBotsWritten: () => () => {},
    ensureStructuredAgentSessionHost: async () => undefined
  } as unknown as OrcaRuntimeService
  const saved = () => JSON.parse(readFileSync(handledPath, 'utf8'))[realm]
  const run = async (upTo: number) => {
    const stop = installZulipConnector({ runtime, credentialPath })
    try {
      // Real sockets on a loaded CI runner can outlast the 1 s default.
      await vi.waitFor(() => expect(saved()).toBe(upTo), { timeout: 5_000 })
    } finally {
      stop()
    }
  }

  await run(105)
  expect(started).toEqual([`zulip:${BOT_USER}:101:start`, `zulip:${BOT_USER}:103:start`])

  // The next start reads only past the saved id.
  received = [...received, dm(106)]
  started.length = 0
  await run(106)
  expect(started).toEqual([`zulip:${BOT_USER}:106:start`])
})
