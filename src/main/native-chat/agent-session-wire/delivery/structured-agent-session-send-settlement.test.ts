import { describe, expect, it } from 'vitest'
import {
  StructuredAgentSessionSendSettlement,
  type SendSettlementJournal
} from './structured-agent-session-send-settlement'

/** One submission whose host-side state the test moves, as the journal would publish it. */
function journalWith(submission: Record<string, unknown>) {
  const state = { submission, read: Promise.withResolvers<void>() }
  const journal = {
    submission: async () => {
      state.read.resolve()
      return state.submission
    },
    cursor: async () => ({ epoch: 'e', sequence: 1 }),
    activeTurnId: () => null
  } as unknown as SendSettlementJournal
  return { state, journal }
}

describe('send settlement: agent-has-it', () => {
  it('waits while the host holds an accepted send, and settles once it hands it to the agent (item 3888)', async () => {
    // Item 3888: the bridge command was accepted at 06:43:33Z, handed to the agent at 06:57:03Z.
    const { state, journal } = journalWith({
      clientMessageId: 'm-1',
      dispatchState: 'accepted',
      handoverRecorded: true
    })
    const settlement = new StructuredAgentSessionSendSettlement(() => journal)
    let settled = false
    const waited = settlement
      .wait('s-1', 'm-1', { until: 'agent-has-it', budgetMs: 5_000 })
      .then((result) => {
        settled = true
        return result
      })
    // The first read found it held; let that settle attempt finish before checking.
    await state.read.promise
    for (let tick = 0; tick < 5; tick += 1) {
      await Promise.resolve()
    }
    expect(settled).toBe(false)
    state.submission = { ...state.submission, handedOverAt: 2 }
    settlement.publish('s-1', journal)
    expect((await waited)?.value).toMatchObject({ clientMessageId: 'm-1' })
  })

  it('settles at once for a send the host does not hold', async () => {
    const { journal } = journalWith({ clientMessageId: 'm-2', dispatchState: 'accepted' })
    const settlement = new StructuredAgentSessionSendSettlement(() => journal)
    const result = await settlement.wait('s-1', 'm-2', { until: 'agent-has-it', budgetMs: 5_000 })
    expect(result?.value).toMatchObject({ clientMessageId: 'm-2' })
  })
})
