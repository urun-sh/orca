import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import type { ConversationEvent } from '../external-conversations/external-conversation-events'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { replyOnZulip } from './zulip-bot-act'
import { zulipShortName } from './zulip-bot-users'
import { installZulipConnector } from './zulip-connector'

// A progress note sent with `orca bot reply` mid-turn swallowed the turn's final answer.
const BOT = 'ada00000-0000-4000-8000-000000000000'
const BOT_USER = 36

const cleanups: (() => void)[] = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).toReversed()) {
    cleanup()
  }
  vi.restoreAllMocks()
})

/** A DM wakes the bot through its queue; `turn` then replies mid-turn and ends the turn. */
async function wokenByZulip() {
  const posted: string[] = []
  let woken = false
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://zulip')
    const answer = (body: Record<string, unknown>) =>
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
      // The queue hears the DM once; after that the poll just waits.
      if (!woken) {
        woken = true
        const message = {
          id: 101,
          sender_id: 35,
          sender_full_name: 'Member',
          sender_email: 'member@zulip.test',
          type: 'private',
          subject: '',
          display_recipient: [
            { id: 35, full_name: 'Member' },
            { id: BOT_USER, full_name: 'Ada' }
          ],
          content: 'is it deployed?',
          timestamp: 0
        }
        answer({ events: [{ id: 0, type: 'message', message }] })
      }
    } else if (request.method === 'POST' && path === '/messages') {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        posted.push(new URLSearchParams(body).get('content') ?? '')
        answer({})
      })
    } else {
      answer({ messages: [], found_oldest: true })
    }
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  cleanups.push(() => {
    server.closeAllConnections()
    server.close()
  })
  const dir = mkdtempSync(join(tmpdir(), 'orca-zulip-turn-end-'))
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
  const credentialPath = join(dir, 'zulip-bots.json')
  writeFileSync(
    credentialPath,
    JSON.stringify({
      realm: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
      email: 'orca@zulip.test',
      apiKey: 'key',
      owners: ['member@zulip.test']
    })
  )

  let tell: (event: ConversationEvent) => void = () => {}
  const started = Promise.withResolvers<ConversationKey>()
  const seam = {
    watch: (_host: unknown, listener: (event: ConversationEvent) => void) => {
      tell = listener
      return () => {}
    },
    linkedChat: () => null,
    receipts: { known: () => false },
    start: async (_host: unknown, key: ConversationKey) => {
      started.resolve(key)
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
  cleanups.push(installZulipConnector({ runtime, credentialPath }))
  const key = await started.promise

  const turn = async (turnId: number, notes: string[], final: string) => {
    const target = { key, turnId, worktreeId: 'wt', place: 'DM' }
    for (const note of notes) {
      await replyOnZulip(BOT, 'pane', undefined, target, note)
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the connector reads only these fields of a turn's end.
    tell({
      kind: 'turn-ended',
      conversation: key,
      turnId,
      lastAssistantMessage: final
    } as ConversationEvent)
  }
  const expectPosts = (words: string[]) => vi.waitFor(() => expect(posted).toEqual(words))
  return { turn, expectPosts }
}

it('posts the final answer after a progress note', async () => {
  const { turn, expectPosts } = await wokenByZulip()
  await turn(1, ['Checking the pins.'], 'Yes, it is deployed.')
  await expectPosts(['Checking the pins.', 'Yes, it is deployed.'])
})

it('posts only the note when the final message is NO_REPLY', async () => {
  const { turn, expectPosts } = await wokenByZulip()
  await turn(1, ['Yes, it is deployed.'], 'NO_REPLY')
  // The next turn's answer shows nothing went out in between.
  await turn(2, [], 'Anything else?')
  await expectPosts(['Yes, it is deployed.', 'Anything else?'])
})

it('does not post again the words `bot reply` already posted in that turn', async () => {
  const { turn, expectPosts } = await wokenByZulip()
  await turn(1, ['Checking the pins.', 'Yes, it is deployed.'], 'Yes, it is deployed.\n')
  // A later turn saying the same still says it.
  await turn(2, [], 'Yes, it is deployed.')
  await expectPosts(['Checking the pins.', 'Yes, it is deployed.', 'Yes, it is deployed.'])
})
