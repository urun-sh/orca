import { describe, expect, it, vi } from 'vitest'
import { createBotAutomationDispatcher, type BotAutomationSessions } from './bot-automation-launch'

const SENT = { sessionId: 'sent-to', clientMessageId: 'm1', fingerprint: 'f' }

function launch(inLiveCall: boolean, runsIn: 'chat' | 'new' = 'chat') {
  const sessions = {
    startConversation: vi.fn(async () => ({ ...SENT, sessionId: 'new-chat' })),
    sendToChat: vi.fn(async () => ({ ...SENT, sessionId: 'home-chat' })),
    sendToBotChat: vi.fn(async () => SENT),
    sendToSession: vi.fn(async () => SENT),
    release: vi.fn(async () => {}),
    inLiveCall: vi.fn(async () => inLiveCall)
  } satisfies BotAutomationSessions
  const deliver = vi.fn(async () => ({}))
  const results = {
    watch: async () => ({
      next: () => Promise.resolve({ unavailable: 'unread' as const }),
      dispose() {}
    }),
    deliver,
    couldNotStart() {}
  }
  const dispatch = createBotAutomationDispatcher(sessions, results as never)
  const started = dispatch({
    automation: { id: 'a1', name: 'Check inbox', prompt: 'Check the inbox.' },
    run: { id: 'r1', createdAt: 1, trigger: 'scheduled', title: 'Check inbox', scheduledFor: 1 },
    target: { bot: { id: 'bot1', name: 'CEO Home' }, workspaceId: 'w1', runsIn, cwd: '/tmp' }
  } as never)
  return { sessions, deliver, started }
}

describe('a bot automation run aimed at a chat on a live call', () => {
  it('runs in a new chat instead of queueing behind the call', async () => {
    const { sessions, deliver, started } = launch(true)
    const { chatSessionId, completion } = await started
    await completion

    expect(sessions.startConversation).toHaveBeenCalledTimes(1)
    expect(sessions.sendToChat).not.toHaveBeenCalled()
    expect(chatSessionId).toBe('new-chat')
    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({ target: expect.objectContaining({ runsIn: 'new' }) })
    )
    // A conversation of the run's own is released once it ends, as a `runsIn: new` run's is.
    expect(sessions.release).toHaveBeenCalledWith('new-chat')
  })

  it('goes to the chat as usual when no call is on it', async () => {
    const { sessions, started } = launch(false)
    const { chatSessionId } = await started

    expect(sessions.sendToChat).toHaveBeenCalledTimes(1)
    expect(sessions.startConversation).not.toHaveBeenCalled()
    expect(chatSessionId).toBe('home-chat')
  })
})
