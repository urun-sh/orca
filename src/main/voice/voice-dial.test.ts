import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { dialBot, startBridgeCommand, type BridgeChat, type VoiceDialer } from './voice-dial'

function chats({ busy }: { busy: boolean }) {
  const seen: { sends: string[]; ownChats: string[]; withdrawn: string[] } = {
    sends: [],
    ownChats: [],
    withdrawn: []
  }
  const handedOver = Promise.withResolvers<void>()
  const chat: BridgeChat = {
    busy: () => busy,
    startOwnChat: async (text) => {
      seen.ownChats.push(text)
      return { sessionId: 'own-chat', clientMessageId: 'm-own' }
    },
    send: async (text, delivery, to) => {
      seen.sends.push(to ? `${delivery} to ${to}: ${text}` : `${delivery}: ${text}`)
      return { sessionId: to ?? 'home-chat', clientMessageId: 'm-home' }
    },
    // As the real wait: it rejects once the call gives up, at once when it already has.
    agentHasIt: (_sessionId, _clientMessageId, signal) => {
      const gaveUp = () => handedOver.reject(new Error('gave up'))
      if (signal.aborted) {
        gaveUp()
      }
      signal.addEventListener('abort', gaveUp, { once: true })
      return handedOver.promise
    },
    withdraw: async (sessionId, clientMessageId) => {
      seen.withdrawn.push(`${sessionId}/${clientMessageId}`)
    }
  }
  return { chat, seen, handedOver }
}

function quietDialer(): VoiceDialer & { statuses: string[] } {
  const statuses: string[] = []
  return {
    statuses,
    status: (text) => statuses.push(text),
    forward: () => {},
    gone: () => false,
    onGone: () => () => {}
  }
}

describe('voice dial: the bridge command', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('gives an idle Home Chat the command as a new prompt, never a steer (item 3888)', async () => {
    const { chat, seen, handedOver } = chats({ busy: false })
    let tookIt: string | null = null
    const started = startBridgeCommand(
      chat,
      '/urun-live bridge ws://x ana',
      new AbortController().signal
    )
    void started.then((sessionId) => (tookIt = sessionId))
    await Promise.resolve()
    expect(seen.sends).toEqual(['queue: /urun-live bridge ws://x ana'])
    expect(seen.ownChats).toEqual([])
    // Accepted is not enough: the chat has it only once its host hands it to the agent.
    expect(tookIt).toBeNull()
    handedOver.resolve()
    expect(await started).toBe('home-chat')
  })

  it('starts a chat of its own when the Home Chat is mid-turn', async () => {
    const { chat, seen, handedOver } = chats({ busy: true })
    handedOver.resolve()
    expect(
      await startBridgeCommand(chat, '/urun-live bridge ws://x ana', new AbortController().signal)
    ).toBe('own-chat')
    expect(seen.sends).toEqual([])
    expect(seen.ownChats).toEqual(['/urun-live bridge ws://x ana'])
  })

  it('runs a call in the chat its link was asked from, never the Home Chat or a chat of its own (item 3888)', async () => {
    // Item 3888: a link asked for in a Slack thread's chat ran its call in the Home Chat, which had
    // none of the thread's context, and the thread's chat had no call to drive.
    for (const busy of [false, true]) {
      const { chat, seen, handedOver } = chats({ busy })
      handedOver.resolve()
      expect(
        await startBridgeCommand(
          chat,
          '/urun-live bridge ws://x ana',
          new AbortController().signal,
          'thread-chat'
        )
      ).toBe('thread-chat')
      // Queued behind the turn that asked for the link, as a new prompt.
      expect(seen.sends).toEqual(['queue to thread-chat: /urun-live bridge ws://x ana'])
      expect(seen.ownChats).toEqual([])
    }
  })

  it('takes back a command the call gave up on, so it never runs after the call (item 3888)', async () => {
    // Item 3888: commands the dials had given up on ran 12 minutes later, each on a dead token.
    const { chat, seen } = chats({ busy: false })
    const call = new AbortController()
    const started = startBridgeCommand(chat, '/urun-live bridge ws://x ana', call.signal)
    await Promise.resolve()
    expect(seen.sends).toHaveLength(1)
    call.abort()
    await expect(started).rejects.toThrow('gave up')
    expect(seen.withdrawn).toEqual(['home-chat/m-home'])
  })

  it('takes back a command whose send was still in flight when the call gave up', async () => {
    const { chat, seen } = chats({ busy: false })
    const sending = Promise.withResolvers<{ sessionId: string; clientMessageId: string }>()
    chat.send = () => sending.promise
    const call = new AbortController()
    const started = startBridgeCommand(chat, '/urun-live bridge ws://x ana', call.signal)
    call.abort()
    sending.resolve({ sessionId: 'home-chat', clientMessageId: 'm-late' })
    await expect(started).rejects.toThrow()
    expect(seen.withdrawn).toEqual(['home-chat/m-late'])
  })

  it('takes back nothing once the agent has the command', async () => {
    const { chat, seen, handedOver } = chats({ busy: false })
    handedOver.resolve()
    await startBridgeCommand(chat, '/urun-live bridge ws://x ana', new AbortController().signal)
    expect(seen.withdrawn).toEqual([])
  })

  it('gives up on a chat that has not handed its agent the command within 30 s, and asks the caller to call again', async () => {
    vi.useFakeTimers()
    const bridges = new VoiceBridges()
    let gaveUp: AbortSignal | undefined
    const tokens: string[] = []
    const dialed = dialBot(
      {
        bridges,
        // Item 3888: the chat held the command for 12 minutes while the caller waited.
        startBridge: (_botId, url, _by, signal) => {
          tokens.push(url)
          gaveUp = signal
          return Promise.withResolvers<string>().promise
        },
        setComputer: async () => {},
        restartAgent: async () => true
      },
      { bot: { id: 'bot-1', name: 'Ada' }, by: 'ana@urun.sh', port: 1, label: 'test' },
      quietDialer()
    )
    let result: Awaited<typeof dialed> | undefined
    void dialed.then((value) => (result = value))
    await vi.advanceTimersByTimeAsync(29_000)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(result).toEqual({ failed: 'Ada did not take the call within 30 s; call again' })
    // The chat's wait is aborted, and only one dial was tried: a restart cannot
    // help a chat that never took the command.
    expect(gaveUp?.aborted).toBe(true)
    expect(tokens).toHaveLength(1)
  })
})
