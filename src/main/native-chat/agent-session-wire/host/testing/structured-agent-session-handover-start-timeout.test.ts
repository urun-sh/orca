import { afterEach, expect, it, vi } from 'vitest'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

const HANDOVER_START_TIMEOUT_MS = 5 * 60_000
let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  vi.useRealTimers()
  await rig?.dispose()
  rig = undefined
})

function dispatchedTexts(): string {
  return rig!.dispatch.mock.calls.map((call) => JSON.stringify(call)).join('\n')
}

/** The first dispatch never starts a provider turn; cards queued behind it wait. */
async function handoverWithoutProviderStartAndWaitingCards() {
  rig = await createQueuedMessageTestRig({ restartable: false })
  rig.dispatch.mockImplementationOnce(() => new Promise(() => {}))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const handover = await rig.workingSend()
  rig.send('card one', 'queue-if-active')
  rig.send('card two', 'queue-if-active')
  return handover
}


it('keeps waiting cards behind a handover with no provider start before the 5 minute bound', async () => {
  const handover = await handoverWithoutProviderStartAndWaitingCards()
  await vi.advanceTimersByTimeAsync(HANDOVER_START_TIMEOUT_MS - 1_000)
  expect(await rig!.submission(handover)).toMatchObject({ dispatchState: 'pending' })
  expect(dispatchedTexts()).not.toContain('card one')
  await vi.advanceTimersByTimeAsync(1_000)
})

it('rejects a handover with no provider start at 5 minutes with no provider item', async () => {
  const handover = await handoverWithoutProviderStartAndWaitingCards()
  await vi.advanceTimersByTimeAsync(HANDOVER_START_TIMEOUT_MS)
  await eventually(async () => {
    expect(await rig!.submission(handover)).toMatchObject({
      dispatchState: 'rejected',
      providerItemId: null
    })
  })
})
