import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { ZulipApi, zulipAgent } from './zulip-api'
import { listenToZulipQueue, ZULIP_RETRY_MIN_MS } from './zulip-event-queue'

/** Waits on real I/O (fake timers stand still) until `done`, or 2 s. */
async function until(done: () => boolean): Promise<void> {
  const giveUp = Date.now() + 2_000
  while (!done() && Date.now() < giveUp) {
    await nextTurn()
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

it('polls the same queue again on a new socket when Zulip accepts a poll and never answers', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let registers = 0
  const polls: (string | null)[] = []
  const held: ServerResponse[] = []
  let dropped = 0
  // A dead CONNECT tunnel: the request goes in, nothing ever comes back.
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://zulip')
    if (request.method === 'POST' && url.pathname === '/api/v1/register') {
      registers += 1
      response.end(JSON.stringify({ result: 'success', queue_id: 'q1', last_event_id: -1 }))
      return
    }
    polls.push(url.searchParams.get('queue_id'))
    held.push(response)
    response.on('close', () => (dropped += 1))
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const site = { realm: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  const api = new ZulipApi(site, { email: 'ada-bot@zulip.test', apiKey: 'key' }, zulipAgent(site))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const stop = new AbortController()
  const loop = listenToZulipQueue(
    { botId: 'b1', userId: 7, fullName: 'Ada', api },
    stop.signal,
    () => {},
    () => {}
  )
  try {
    await until(() => polls.length === 1)
    expect(polls).toEqual(['q1'])

    await vi.advanceTimersByTimeAsync(89_000)
    expect(warn).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1_000)
    await until(() => warn.mock.calls.length > 0 && dropped === 1)
    expect(warn.mock.calls).toEqual([["[zulip] Ada's poll timed out; reconnecting"]])
    expect(dropped).toBe(1)

    await vi.advanceTimersByTimeAsync(ZULIP_RETRY_MIN_MS)
    await until(() => polls.length === 2)
    expect(polls).toEqual(['q1', 'q1'])
    expect(registers).toBe(1)
  } finally {
    stop.abort()
    await loop
    for (const response of held) {
      response.destroy()
    }
    server.closeAllConnections()
    server.close()
  }
})

it('after a Zulip restart, a hung poll times out, the dropped queue is registered again and the next DM arrives', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const dm = {
    id: 41,
    sender_id: 8,
    sender_full_name: 'Keegan',
    sender_email: 'keegan@zulip.test',
    type: 'private',
    subject: '',
    display_recipient: [
      { id: 7, full_name: 'Ada' },
      { id: 8, full_name: 'Keegan' }
    ],
    content: 'you there?',
    timestamp: 1_797_633_904
  }
  let registers = 0
  const polls: (string | null)[] = []
  const held: ServerResponse[] = []
  // q1's first poll sits on a socket the restart killed; the restarted server no longer knows q1.
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://zulip')
    if (request.method === 'POST' && url.pathname === '/api/v1/register') {
      registers += 1
      response.end(
        JSON.stringify({ result: 'success', queue_id: `q${registers}`, last_event_id: -1 })
      )
      return
    }
    const queue = url.searchParams.get('queue_id')
    polls.push(queue)
    if (polls.length === 1) {
      held.push(response)
    } else if (queue === 'q1') {
      response.statusCode = 400
      response.end(
        JSON.stringify({
          result: 'error',
          code: 'BAD_EVENT_QUEUE_ID',
          msg: 'Bad event queue ID: q1'
        })
      )
    } else if (polls.filter((polled) => polled === queue).length === 1) {
      response.end(
        JSON.stringify({
          result: 'success',
          events: [{ id: 0, type: 'message', message: dm, flags: [] }]
        })
      )
    } else {
      held.push(response)
    }
  })
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const site = { realm: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  const api = new ZulipApi(site, { email: 'ada-bot@zulip.test', apiKey: 'key' }, zulipAgent(site))
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const received: { id: number; flags: string[] }[] = []
  const stop = new AbortController()
  const loop = listenToZulipQueue(
    { botId: 'b1', userId: 7, fullName: 'Ada', api },
    stop.signal,
    (message, flags) => received.push({ id: message.id, flags }),
    () => {}
  )
  try {
    await until(() => polls.length === 1)
    await vi.advanceTimersByTimeAsync(90_000)
    await until(() => warn.mock.calls.length > 0)
    await vi.advanceTimersByTimeAsync(ZULIP_RETRY_MIN_MS)
    await until(() => received.length === 1 && polls.length === 4)
    expect(received).toEqual([{ id: 41, flags: [] }])
    expect(polls).toEqual(['q1', 'q1', 'q2', 'q2'])
    expect(registers).toBe(2)
  } finally {
    stop.abort()
    await loop
    for (const response of held) {
      response.destroy()
    }
    server.closeAllConnections()
    server.close()
  }
})
