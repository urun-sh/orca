import { EventEmitter } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { setImmediate } from 'node:timers/promises'
import type { WebSocket } from 'ws'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { dialBot, startBridgeCommand, type BridgeChat, type VoiceDialer } from './voice-dial'

function chats({ busy, doors = [] }: { busy: boolean; doors?: string[] }) {
  const seen: { sends: string[]; ownChats: string[]; withdrawn: string[]; direct: string[] } = {
    sends: [],
    ownChats: [],
    withdrawn: [],
    direct: []
  }
  const handedOver = Promise.withResolvers<void>()
  const chat: BridgeChat = {
    busy: () => busy,
    homeChat: () => 'home-chat',
    // Only the chats in `doors` run an agent whose urun-live has the door.
    handDirect: async (sessionId, text) => {
      seen.direct.push(`${text} in ${sessionId}`)
      return doors.includes(sessionId)
    },
    startOwnChat: async (text) => {
      seen.ownChats.push(text)
      return { sessionId: 'own-chat', clientMessageId: 'm-own' }
    },
    send: async (text, delivery) => {
      seen.sends.push(`${delivery}: ${text}`)
      return { sessionId: 'home-chat', clientMessageId: 'm-home' }
    },
    sendToSession: async (sessionId, text, delivery) => {
      seen.sends.push(`${delivery}: ${text} in ${sessionId}`)
      return { sessionId, clientMessageId: 'm-asked' }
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
    await setImmediate()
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
    expect(seen.direct).toEqual([])
    expect(seen.ownChats).toEqual(['/urun-live bridge ws://x ana'])
  })

  it('runs the call in the chat its link was asked from, mid-turn or not (item 3888)', async () => {
    const { chat, seen, handedOver } = chats({ busy: true })
    handedOver.resolve()
    expect(
      await startBridgeCommand(
        chat,
        '/urun-live bridge ws://x ana',
        new AbortController().signal,
        'thread-chat'
      )
    ).toBe('thread-chat')
    expect(seen.sends).toEqual(['queue: /urun-live bridge ws://x ana in thread-chat'])
    expect(seen.direct).toEqual(['/urun-live bridge ws://x ana in thread-chat'])
    expect(seen.ownChats).toEqual([])
  })

  it('hands a mid-turn thread chat the join through its urun-live door, never queueing it (item 4471)', async () => {
    // Item 4471: `orca bot join` ran in a thread's turn, and its own command queued behind that turn.
    const { chat, seen } = chats({ busy: true, doors: ['thread-chat'] })
    const join = '/urun-live join https://meet.google.com/abc-defg-hij --relay ws://x --name CEO'
    // Nothing hands a prompt over here: only the door can resolve it.
    expect(await startBridgeCommand(chat, join, new AbortController().signal, 'thread-chat')).toBe(
      'thread-chat'
    )
    expect(seen.direct).toEqual([`${join} in thread-chat`])
    expect(seen.sends).toEqual([])
    expect(seen.withdrawn).toEqual([])
  })

  it('hands an idle Home Chat the command through its door', async () => {
    const { chat, seen } = chats({ busy: false, doors: ['home-chat'] })
    expect(
      await startBridgeCommand(chat, '/urun-live bridge ws://x ana', new AbortController().signal)
    ).toBe('home-chat')
    expect(seen.sends).toEqual([])
    expect(seen.ownChats).toEqual([])
  })

  it('takes back a command the call gave up on, so it never runs after the call (item 3888)', async () => {
    // Item 3888: commands the dials had given up on ran 12 minutes later, each on a dead token.
    const { chat, seen } = chats({ busy: false })
    const call = new AbortController()
    const started = startBridgeCommand(chat, '/urun-live bridge ws://x ana', call.signal)
    await setImmediate()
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

  it('gives up on a chat that has not handed its agent the command within 90 s, and asks the caller to call again', async () => {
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
    await vi.advanceTimersByTimeAsync(89_000)
    expect(result).toBeUndefined()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(result).toEqual({ failed: 'Ada did not take the call within 90 s; call again' })
    // The chat's wait is aborted, and only one dial was tried: a restart cannot
    // help a chat that never took the command.
    expect(gaveUp?.aborted).toBe(true)
    expect(tokens).toHaveLength(1)
  })

  it('connects a call whose new chat takes 45 s to hand its cold agent the command', async () => {
    vi.useFakeTimers()
    const bridges = new VoiceBridges()
    const peer = Object.assign(new EventEmitter(), {
      OPEN: 1,
      readyState: 1,
      send: () => {},
      close: () => {}
    }) as unknown as WebSocket
    const dialed = dialBot(
      {
        bridges,
        // 17:22:09Z: a cold omp start took up to 42 s to its first reply; the 30 s budget refused it.
        startBridge: (_botId, url) => {
          const took = Promise.withResolvers<string>()
          setTimeout(() => {
            const request = {
              url: new URL(url).pathname,
              headers: {},
              socket: { remoteAddress: '127.0.0.1' }
            }
            bridges.claim(request as unknown as IncomingMessage)?.(peer)
            took.resolve('call-chat')
          }, 45_000)
          return took.promise
        },
        setComputer: async () => {},
        restartAgent: async () => true
      },
      { bot: { id: 'bot-1', name: 'Ada' }, by: 'ana@urun.sh', port: 1, label: 'test' },
      quietDialer()
    )
    let result: Awaited<typeof dialed> | undefined
    void dialed.then((value) => (result = value))
    await vi.advanceTimersByTimeAsync(45_000)
    expect(result).toBeUndefined()
    peer.emit('message', Buffer.from(JSON.stringify({ type: 'ready', sessionId: 's-1' })), false)
    await vi.advanceTimersByTimeAsync(0)
    expect(result).toEqual({ peer })
  })
})
