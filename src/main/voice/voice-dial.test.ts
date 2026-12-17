import { afterEach, describe, expect, it, vi } from 'vitest'
import { VoiceBridges } from './voice-bridge'
import { dialBot, startBridgeCommand, type BridgeChat, type VoiceDialer } from './voice-dial'

function chats({ busy }: { busy: boolean }) {
  const seen: { sends: string[]; ownChats: string[] } = { sends: [], ownChats: [] }
  const handedOver = Promise.withResolvers<void>()
  const chat: BridgeChat = {
    busy: () => busy,
    startOwnChat: async (text) => {
      seen.ownChats.push(text)
      return { sessionId: 'own-chat', clientMessageId: 'm-own' }
    },
    send: async (text, delivery) => {
      seen.sends.push(`${delivery}: ${text}`)
      return { sessionId: 'home-chat', clientMessageId: 'm-home' }
    },
    agentHasIt: () => handedOver.promise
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
