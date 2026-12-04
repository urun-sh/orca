import type { AutomationRun } from '../../shared/automations/history/automation-run'

/** Missed slots one automation may catch up on in a single tick; newer work wins over older. */
export const AUTOMATION_CATCH_UP_LIMIT = 10

/** A pathological gap stops counting here; the reported drop is then a floor. */
export const AUTOMATION_CATCH_UP_SCAN_LIMIT = 10_000

export type AutomationCatchUpPlan = {
  /** Oldest first: the newest slots still missing a run, at most the catch-up limit. */
  slots: number[]
  /** Slots older than those, skipped this tick. */
  dropped: number
  /** The oldest skipped slot counted; when truncated, the oldest one it could count. */
  oldestDropped: number | null
  /** The scan limit cut counting short, so `dropped` and `oldestDropped` stop early. */
  truncated: boolean
}

type CatchUpInput = {
  firstDue: number
  latestDue: number
  existingRuns: readonly Pick<AutomationRun, 'scheduledFor' | 'trigger'>[]
  previousOccurrence: (atOrBefore: number) => number | null
  limit?: number
  scanLimit?: number
}

/**
 * Every occurrence due from `firstDue` through `latestDue`, minus slots that already have a run.
 * A restart replays from the same persisted `nextRunAt` and rows, so it lands on the same plan.
 */
export function planAutomationCatchUp(input: CatchUpInput): AutomationCatchUpPlan {
  const limit = input.limit ?? AUTOMATION_CATCH_UP_LIMIT
  const scanLimit = input.scanLimit ?? AUTOMATION_CATCH_UP_SCAN_LIMIT
  const alreadyRun = new Set(
    input.existingRuns.filter((run) => run.trigger !== 'event').map((run) => run.scheduledFor)
  )
  // Newest first, so a long gap keeps the newest slots without walking it twice.
  const newest: number[] = []
  let unrun = 0
  let oldestDropped: number | null = null
  let slot: number | null = input.latestDue
  let scanned = 0
  while (slot !== null && slot >= input.firstDue && scanned < scanLimit) {
    scanned += 1
    if (!alreadyRun.has(slot)) {
      unrun += 1
      if (newest.length < limit) {
        newest.push(slot)
      } else {
        oldestDropped = slot
      }
    }
    slot = input.previousOccurrence(slot - 1)
  }
  const truncated = slot !== null && slot >= input.firstDue
  return {
    slots: newest.toReversed(),
    dropped: Math.max(0, unrun - limit),
    oldestDropped,
    truncated
  }
}
