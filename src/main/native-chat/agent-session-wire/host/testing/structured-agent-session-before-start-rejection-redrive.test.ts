import { afterEach, describe, expect, it } from 'vitest'
import type { AgentMessageSource } from '../../../../../shared/agent-session/journal/agent-session-message-source'
import { agentSessionFailureFact } from '../../../../../shared/agent-session/failures/agent-session-failure'
import { agentSessionFailureWords } from '../../../../../shared/agent-session/failures/agent-session-failure-words'
import { DISPATCH_REJECTED_CANCELLED } from '../../../../../shared/agent-session/requests/structured-agent-session-dispatch-rejection'
import { HOST_TEST_SESSION as SESSION } from './structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

// After a restart, the chat's next send is handed to the provider, which cancels it before its turn
// starts. The cards held since the restart must run instead of waiting for the person forever.
let rig: QueuedMessageTestRig

afterEach(() => rig.dispose())

const MAIL: AgentMessageSource = {
  kind: 'agent',
  senders: [],
  orchestration: { message: 'mail-notice', mailbox: 'term_b', dispatchId: null, messages: [] }
}

/** Cards the restart pause holds. */
async function restartHeld(): Promise<readonly string[]> {
  const pauses = await rig.host
    .collaboratorsForTests()
    .sessions.get(SESSION)!
    .journal.queuedMessages.pauses()
  return pauses.find((pause) => pause.reason === 'restarted')?.messageIds ?? []
}

async function queued(text: string): Promise<string> {
  const result = await rig.send(text, 'queue-if-active').result
  if (!result.ok || !('queued' in result.value)) {
    throw new Error(`expected a queued card, got ${JSON.stringify(result)}`)
  }
  return result.value.queued.messageId
}

/** `waiting` cards held by the restart pause, behind a handed-over attempt with no provider item. */
async function heldBehindHandover(waiting: number) {
  rig = await createQueuedMessageTestRig({ restartable: true })
  await rig.workingSend()
  const cards: string[] = []
  for (let i = 0; i < waiting; i++) {
    cards.push(await queued(`follow-up ${i}`))
  }
  await rig.restartHostProcess()
  await rig.drafts()
  expect(await restartHeld()).toEqual(cards)
  const send = rig.send('update the install docs', 'queue-if-active', {
    internal: true,
    from: MAIL
  })
  expect(await send.result).toMatchObject({ ok: true })
  await eventually(async () =>
    expect(await rig.submission(send.id)).toMatchObject({
      dispatchState: 'pending',
      handoverRecorded: true,
      providerItemId: null
    })
  )
  return { attempt: send.id, cards }
}

const cancelled = () =>
  agentSessionFailureWords(agentSessionFailureFact('cancelled'), { surface: 'rejection' })

async function expectRejectedBeforeStart(id: string): Promise<void> {
  await eventually(async () =>
    expect(await rig.submission(id)).toMatchObject({
      dispatchState: 'rejected',
      providerItemId: null,
      reason: DISPATCH_REJECTED_CANCELLED
    })
  )
}

/** The provider withdraws the handed-over send before its turn starts. */
async function rejectBeforeStart(id: string): Promise<void> {
  await rig.host.settleLateDispatch({
    sessionId: SESSION,
    clientMessageId: id,
    state: 'rejected',
    unrun: true,
    ...cancelled()
  })
  await expectRejectedBeforeStart(id)
}

/** The rejection reached the journal, then the host quit before anything acted on it. */
async function rejectBeforeStartThenQuit(id: string): Promise<void> {
  const { journal } = rig.host.collaboratorsForTests().sessions.get(SESSION)!
  const pending = await journal.reads.input({ kind: 'pending-submissions' })
  const { fence } = pending.submissions.find((entry) => entry.clientMessageId === id)!
  rig.host.stopDelivery()
  await journal.settleLateDispatch({
    clientMessageId: id,
    state: 'rejected',
    unrun: true,
    fence,
    ...cancelled()
  })
  await rig.restartHostProcess()
  await expectRejectedBeforeStart(id)
}

async function expectRedriven(cards: readonly string[]): Promise<void> {
  await eventually(async () => {
    expect({ held: await restartHeld(), card: await rig.handoff(cards[0]) }).toMatchObject({
      held: [],
      card: { queuedMessageId: cards[0] }
    })
  })
}

describe('cards waiting behind a send rejected before its turn started', () => {
  it.each([1, 3])('re-drive %i card(s) right after the rejection', async (waiting) => {
    const { attempt, cards } = await heldBehindHandover(waiting)
    await rejectBeforeStart(attempt)
    await expectRedriven(cards)
  })

  it.each([1, 3])('re-drive %i card(s) when startup recovery reopens the chat', async (waiting) => {
    const { attempt, cards } = await heldBehindHandover(waiting)
    await rejectBeforeStartThenQuit(attempt)
    await rig.drafts()
    await expectRedriven(cards)
  })
})
