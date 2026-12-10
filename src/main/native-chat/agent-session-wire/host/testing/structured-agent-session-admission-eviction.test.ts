import { afterEach, expect, it, vi } from 'vitest'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD
} from './structured-agent-session-host-test-data.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'
import type { AgentSessionIdleConfirmation } from '../../providers/structured-agent-session-adapter'

let rig: QueuedMessageTestRig | undefined
afterEach(async () => rig?.dispose())

/** A chat whose one turn finished: its agent is still resident, as a done chat's ACP is. */
async function doneChat(idleSweep?: { keepsAgent: (sessionId: string) => boolean }) {
  let clock = NOW
  const current = await createQueuedMessageTestRig({
    restartable: true,
    now: () => clock,
    ...(idleSweep ? { idleSweep } : {})
  })
  rig = current
  await current.settleAccepted(await current.workingSend(), 'one')
  await eventually(() =>
    expect(current.host.collaboratorsForTests().conversationDelivery.loop.isRunning(SESSION)).toBe(
      false
    )
  )
  const confirmIdle = vi.fn((): Promise<AgentSessionIdleConfirmation> | undefined => undefined)
  current.host.deps.adapter.confirmIdle = confirmIdle
  return {
    rig: current,
    confirmIdle,
    child: () => current.host.collaboratorsForTests().sessions.get(SESSION)?.child,
    later: (ms: number) => {
      clock += ms
    }
  }
}

it('stops a done chat for a waiting new chat, and its next message resumes it', async () => {
  const chat = await doneChat()
  chat.later(1_000)

  await expect(chat.rig.host.evictForAdmission(0)).resolves.toEqual({
    sessionId: SESSION,
    idleMs: 1_000
  })
  // An evicted chat is unloaded: no session in memory, so no agent either.
  expect(chat.child()).toBeUndefined()
  expect(chat.confirmIdle).toHaveBeenCalledWith(SESSION, { processTree: true })

  const starts = chat.rig.starts.mock.calls.length
  const fence = chat.rig.store.getConversation(SESSION)!.currentFence
  const { id, result } = chat.rig.send('and then?', undefined, { fence })
  expect(await result).toMatchObject({ ok: true })
  await eventually(async () => expect((await chat.rig.submission(id))?.handedOverAt).toBeDefined())
  expect(chat.rig.starts.mock.calls.length).toBe(starts + 1)
})

it('never stops a chat mid-turn', async () => {
  const chat = await doneChat()
  await chat.rig.workingSend()
  chat.rig
    .providerEvents()
    .appendItem(
      { provider: 'codex', threadId: THREAD, turnId: 'working', ordinal: 0 },
      { kind: 'turn', turnId: 'working', state: 'running' },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  await chat.rig.host.flushStreamedEvents(SESSION)
  const running = chat.child()
  chat.later(60_000)

  const outcome = await chat.rig.host.evictForAdmission(0)
  expect(outcome.sessionId).toBeNull()
  expect(chat.child()).toBe(running)
  expect(chat.rig.closeSession).not.toHaveBeenCalled()
})

it('keeps a done chat whose agent still runs a process, and says why', async () => {
  const chat = await doneChat()
  chat.confirmIdle.mockImplementation(() => Promise.resolve('busy'))
  const resident = chat.child()
  chat.later(60_000)

  await expect(chat.rig.host.evictForAdmission(0)).resolves.toEqual({
    sessionId: null,
    reason: 'all 1 started resident agents hold a turn, owed work or a running process'
  })
  expect(chat.child()).toBe(resident)
})

it('keeps a done chat whose agent runs a live call until the call ends', async () => {
  const calls = new Set([SESSION])
  const chat = await doneChat({ keepsAgent: (sessionId) => calls.has(sessionId) })
  const resident = chat.child()
  chat.later(60_000)

  expect((await chat.rig.host.evictForAdmission(0)).sessionId).toBeNull()
  expect(chat.child()).toBe(resident)

  calls.delete(SESSION)
  expect((await chat.rig.host.evictForAdmission(0)).sessionId).toBe(SESSION)
  expect(chat.child()).toBeUndefined()
})
