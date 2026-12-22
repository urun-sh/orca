import { describe, expect, it, vi } from 'vitest'
import type { ExternalConversationHost } from '../external-conversations/external-conversation-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import { createAskThreadWake, isAskAuthor } from './connector-ask-thread-wake'
import { dispatchBatch } from './connector-delivery-batches'
import { handleThreadMute, type ThreadMuteDeps } from './connector-thread-mute'

const ASK_ID = '288c96f6-d338-4f99-b0b4-97498d45e62f'
const ASK_ROOT = `Pay the Linode balance https://admin.urun.sh/a/${ASK_ID}`
const conversation = { source: 'slack', externalId: 'T1:C1:1800000000.000100:U0BOT' }

type Author = { userId: string; name?: string; app?: true }
const HUMAN: Author = { userId: 'U0JOE', name: 'Joe Lee' }
const ASKEE: Author = { userId: 'U0MARK', name: 'Mark Lee' }
const REQUESTER: Author = { userId: 'U0SURF', name: 'Orca Surface', app: true }
const OTHER_BOT: Author = { userId: 'U0OTHER', name: 'Orca Product', app: true }

const send = (text: string, author: Author, extra: Record<string, unknown> = {}) => ({
  kind: 'send',
  deliveryId: `d-${Math.random()}`,
  expiresAt: 1_900_000_000_000,
  conversation,
  text,
  asker: {
    ...author,
    role: 'member',
    place: { kind: 'public_channel', id: 'C1' },
    text,
    context: []
  },
  ...extra
})

function thread(options: {
  root?: string | null
  ask?: { status: number; body: unknown }
  mentionsKnown?: boolean
}) {
  const turns: string[] = []
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fakes of the members this path calls.
  const seam = {
    send: async (_host: unknown, _key: unknown, _id: string, message: { text: string }) => {
      turns.push(message.text)
      return { outcome: 'accepted' }
    },
    receipts: {
      run: (_k: unknown, _d: unknown, _m: unknown, _t: unknown, run: () => unknown) => run(),
      known: () => false,
      heldByMute: () => null,
      carried: async (_k: unknown, _d: unknown, _t: unknown, done: Promise<unknown>) => done
    }
  } as unknown as ExternalConversationSeam
  const readRoot = vi.fn(async () => (options.root === undefined ? ASK_ROOT : options.root))
  const fetchAsk = vi.fn(async () => {
    const ask = options.ask ?? {
      status: 200,
      body: { ask: { askee: 'Mark', requester: 'orca-surface' } }
    }
    return new Response(JSON.stringify(ask.body), { status: ask.status })
  })
  const warn = vi.fn()
  const deps: ThreadMuteDeps = {
    waiting: new Map(),
    read: () => ({ botId: 'bot1', muted: false }),
    write: async () => {},
    queued: async (_key, work) => {
      await work?.()
      return undefined
    },
    mentionsKnown: () => options.mentionsKnown ?? true,
    askWake: createAskThreadWake({
      readRoot,
      token: () => 'test-token',
      fetch: fetchAsk as unknown as typeof fetch,
      warn
    })
  }
  const machine = {
    runTrigger: async () => false,
    threadMute: (
      delivery: Parameters<typeof handleThreadMute>[1],
      record: Parameters<typeof handleThreadMute>[2],
      carriedBefore?: Promise<boolean>
    ) => handleThreadMute(deps, delivery, record, carriedBefore)
  }
  const deliver = async (...deliveries: ReturnType<typeof send>[]) =>
    await Promise.all(
      dispatchBatch(
        seam,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fakes of the members this path calls.
        {} as ExternalConversationHost,
        machine,
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: test fakes of the members this path calls.
        deliveries as unknown as Parameters<typeof dispatchBatch>[3],
        () => 60_000
      ).map((entry) => entry.done)
    )
  return { turns, deliver, readRoot, fetchAsk, warn }
}

describe('a reply in a thread rooted at an ask post', () => {
  it('wakes the bot when it @mentions it, without looking the ask up', async () => {
    const { turns, deliver, fetchAsk } = thread({})
    await deliver(send('can you check?', HUMAN, { mentioned: true }))
    await deliver(send('hi', OTHER_BOT, { bareMention: true }))
    expect(turns).toEqual(['can you check?', 'hi'])
    expect(fetchAsk).not.toHaveBeenCalled()
  })

  it('wakes the bot when its author is the ask requester', async () => {
    const { turns, deliver, fetchAsk } = thread({})
    await deliver(send('still blocked', REQUESTER))
    expect(turns).toEqual(['still blocked'])
    expect(fetchAsk).toHaveBeenCalledWith(
      `https://admin.urun.sh/api/v1/asks/${ASK_ID}`,
      expect.objectContaining({ headers: { authorization: 'Bearer test-token' } })
    )
  })
  it('wakes the bot when its author is the ask askee, the person it is addressed to', async () => {
    const { turns, deliver } = thread({})
    await deliver(send('paid, check the balance', ASKEE))
    expect(turns).toEqual(['paid, check the balance'])
  })

  it('does not wake the bot for another person without a mention', async () => {
    const { turns, deliver } = thread({})
    const [result] = await deliver(send('I will pay it tomorrow', HUMAN))
    expect(turns).toEqual([])
    expect(result).toEqual({ outcome: 'accepted' })
  })

  it('does not wake the bot for another bot without a mention', async () => {
    const { turns, deliver } = thread({})
    await deliver(send('noted', OTHER_BOT))
    expect(turns).toEqual([])
  })

  it('looks the ask up once for the replies that follow', async () => {
    const { turns, deliver, fetchAsk, readRoot } = thread({})
    await deliver(send('one', HUMAN))
    await deliver(send('two', REQUESTER))
    await deliver(send('three', HUMAN))
    await deliver(send('four', ASKEE))
    expect(turns).toEqual(['two', 'four'])
    expect(fetchAsk).toHaveBeenCalledTimes(1)
    expect(readRoot).toHaveBeenCalledTimes(1)
  })
})

describe('a reply in a thread whose root is not an ask post', () => {
  it('wakes the bot as before, and reads the root once', async () => {
    const { turns, deliver, readRoot, fetchAsk } = thread({ root: 'standup notes' })
    await deliver(send('first', HUMAN))
    await deliver(send('second', OTHER_BOT))
    expect(turns).toEqual(['first', 'second'])
    expect(readRoot).toHaveBeenCalledTimes(1)
    expect(fetchAsk).not.toHaveBeenCalled()
  })
})

describe('an ask thread whose lookup fails', () => {
  it.each([
    ['the ask API answers non-200', { ask: { status: 503, body: {} } }],
    ['the ask has no askee or requester', { ask: { status: 200, body: { ask: { title: 'x' } } } }],
    ['the root cannot be read', { root: null }]
  ])('wakes the bot and logs one line when %s', async (_name, options) => {
    const { turns, deliver, warn } = thread(options)
    await deliver(send('please look', HUMAN))
    expect(turns).toEqual(['please look'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(warn.mock.calls[0]?.[0]).not.toContain('test-token')
  })
})

describe('the people an ask names', () => {
  const ask = { askee: 'Mark', requester: 'orca-surface' }
  it('are matched on a Slack user id, else on a display name, its first word, or the bot it wrote for', () => {
    expect(isAskAuthor({ askee: 'U0MARK' }, { userId: 'U0MARK' })).toBe(true)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Mark' })).toBe(true)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Mark Lee' })).toBe(true)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Orca Surface' })).toBe(true)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Surface' })).toBe(true)
    expect(
      isAskAuthor(ask, { userId: 'U1', name: 'Joe', via: { userId: 'U2', name: 'Surface' } })
    ).toBe(true)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Joe Lee' })).toBe(false)
    expect(isAskAuthor(ask, { userId: 'U1', name: 'Marketing Bot' })).toBe(false)
    expect(isAskAuthor(ask, { userId: 'U1' })).toBe(false)
  })
})
