import { OrchestrationError } from '../../../../../../orchestration/orchestration-error'

/** A healthy placement takes seconds: one still going after this is stuck, and it holds one of the
 *  few long-poll slots every worker start needs. */
const PLACEMENT_TIMEOUT_MS = 5 * 60_000

/** One wait per Dispatch, in this runtime only: a restart ends it (see settleRestartCutWorkerStart). */
const waits = new Map<string, { controller: AbortController; ended: Promise<void> }>()
const placements = new Map<string, AbortController>()

/** Starts `wait` as this Dispatch's background wait, ending any earlier one. */
export function registerWorkerStartWait(
  dispatchId: string,
  wait: (signal: AbortSignal) => Promise<void>
): void {
  waits.get(dispatchId)?.controller.abort()
  const controller = new AbortController()
  const ended = wait(controller.signal).finally(() => {
    if (waits.get(dispatchId)?.controller === controller) {
      waits.delete(dispatchId)
    }
  })
  waits.set(dispatchId, { controller, ended })
}

/** A stop or abandon ends the wait; the Dispatch's own state already says why. */
export function cancelWorkerStartWait(dispatchId: string): void {
  waits.get(dispatchId)?.controller.abort()
  placements
    .get(dispatchId)
    ?.abort(
      new OrchestrationError(
        'dispatch_inactive',
        `Dispatch ${dispatchId} was stopped or abandoned while its worker was being placed.`
      )
    )
}

/** Runs `place`, giving up on a stop or abandon, or after 5 minutes (longer if the caller asked to
 *  wait longer). Its filesystem waits cannot be interrupted, so it carries on: the aborted signal
 *  tells it to start no agent. */
export async function awaitWorkerPlacement<T>(
  dispatchId: string,
  requestedTimeoutMs: number | undefined,
  place: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const timeoutMs = Math.max(PLACEMENT_TIMEOUT_MS, requestedTimeoutMs ?? 0)
  const controller = new AbortController()
  const givenUp = Promise.withResolvers<never>()
  controller.signal.addEventListener('abort', () => givenUp.reject(controller.signal.reason), {
    once: true
  })
  const timer = setTimeout(() => {
    controller.abort(
      new Error(
        `Placing the worker did not finish within ${timeoutMs} ms. No agent will start; a worktree may still appear.`
      )
    )
  }, timeoutMs)
  placements.set(dispatchId, controller)
  try {
    return await Promise.race([place(controller.signal), givenUp.promise])
  } finally {
    clearTimeout(timer)
    placements.delete(dispatchId)
  }
}

const afterWaits = new Set<string>()

/** Runs `then` once this Dispatch's background wait has handed over, failed or been cancelled, however
 *  often it is asked for `purpose`: what a start's caller does after its receipt is done again then. */
export function afterWorkerStartWait(dispatchId: string, purpose: string, then: () => void): void {
  const ended = waits.get(dispatchId)?.ended
  const key = `${dispatchId}:${purpose}`
  if (!ended || afterWaits.has(key)) {
    return
  }
  afterWaits.add(key)
  void ended
    .then(() => {
      afterWaits.delete(key)
      then()
    })
    .catch((error: unknown) => {
      console.warn('[orchestration] work after a worker start failed', key, error)
    })
}
