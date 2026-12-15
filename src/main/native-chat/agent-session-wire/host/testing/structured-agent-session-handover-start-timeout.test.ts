import { afterEach, expect, it, vi } from 'vitest'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

const HANDOVER_START_TIMEOUT_MS = 5 * 60_000
let rig: QueuedMessageTestRig | undefined
afterEach(async () => {
  vi.restoreAllMocks()
  await rig?.dispose()
  rig = undefined
})

function dispatchedTexts(): string {
  return rig!.dispatch.mock.calls.map((call) => JSON.stringify(call)).join('\n')
}

/** Holds every 5 minute timer for the test to fire. All other timers keep the real clock: a fake
 * one would also time out journal reader threads that are still opening. */
function holdStartBounds(): (() => void)[] {
  const bounds: (() => void)[] = []
  const timer = globalThis.setTimeout
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay === HANDOVER_START_TIMEOUT_MS) {
      bounds.push(() => callback(...args))
      return timer(() => {}, 0)
    }
    return timer(callback, delay, ...args)
  })
  return bounds
}

/** The first dispatch never starts a provider turn; cards queued behind it wait. */
async function handoverWithoutProviderStartAndWaitingCards() {
  rig = await createQueuedMessageTestRig()
  rig.dispatch.mockImplementationOnce(() => new Promise(() => {}))
  const bounds = holdStartBounds()
  const handover = await rig.workingSend()
  rig.send('card one', 'queue-if-active')
  rig.send('card two', 'queue-if-active')
  return { handover, bounds }
}

it('keeps waiting cards behind a handover with no provider start before the 5 minute bound', async () => {
  const { handover, bounds } = await handoverWithoutProviderStartAndWaitingCards()
  expect(bounds).toHaveLength(1)
  expect(await rig!.submission(handover)).toMatchObject({ dispatchState: 'pending' })
  expect(dispatchedTexts()).not.toContain('card one')
  // The dispatch never settles; the bound lets teardown finish.
  bounds[0]!()
})

it('rejects a handover with no provider start at 5 minutes with no provider item', async () => {
  const { handover, bounds } = await handoverWithoutProviderStartAndWaitingCards()
  expect(bounds).toHaveLength(1)
  bounds[0]!()
  await eventually(async () => {
    expect(await rig!.submission(handover)).toMatchObject({
      dispatchState: 'rejected',
      providerItemId: null
    })
  })
})
