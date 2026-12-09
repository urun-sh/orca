// One scheduler tick: each automation whose time came, a wait at its deadline or expiry included.
import type { Automation } from '../../shared/automations/automation-definition'
import { onceClaimed, onceDueAt, onceRunFinished } from '../../shared/automation-once'
import { AutomationDispatchCancelledError } from './dispatch/automation-dispatch-cancelled-error'
import { recordUnevaluableAutomation } from './dispatch/dispatch-refusal'
import { runScheduledOccurrence, type AutomationTriggerRunContext } from './automation-trigger-runs'

/** Runs what is due, in list order; a malformed one never stops the rest. */
export async function runDueAutomations(input: {
  ctx: AutomationTriggerRunContext
  now: number
  /** False once the service stops or restarts; nothing more starts. */
  isActive: () => boolean
  captureTarget: (listed: Automation) => Automation
}): Promise<void> {
  const { ctx, now } = input
  for (const automation of ctx.store.listAutomations()) {
    if (!input.isActive()) {
      break
    }
    if (ctx.catchUp.isActive(automation.id)) {
      // Attach to the chain: its next slot starts on the run's completion signal, not this tick.
      try {
        await (automation.enabled
          ? ctx.catchUp.observe(automation.id, now)
          : ctx.catchUp.abandon(automation.id))
      } catch (error) {
        console.error('[automations] catch-up chain tick failed:', automation.id, error)
      }
      continue
    }
    if (automation.once && (await removeFinishedWait(ctx, automation.id))) {
      continue
    }
    if (!automation.enabled || (onceDueAt(automation) ?? automation.nextRunAt) > now) {
      continue
    }
    if (automation.once) {
      // Detached: a wait's run starts a chat, which can queue for hours at the new-chat admission
      // cap, and its lane can be held by another queued launch. The pass goes on to the rest, the
      // prechecks that free slots included; the run row shows the queued launch.
      void runOnceDue(ctx, automation.id, now).catch((error: unknown) =>
        recordDueFailure(input, automation, error)
      )
      continue
    }
    try {
      await runScheduledOccurrence(ctx, input.captureTarget(automation), now)
    } catch (error) {
      await recordDueFailure(input, automation, error)
    }
  }
}

async function recordDueFailure(
  input: { ctx: AutomationTriggerRunContext; isActive: () => boolean },
  automation: Automation,
  error: unknown
): Promise<void> {
  const { ctx } = input
  if (
    !(error instanceof AutomationDispatchCancelledError) &&
    input.isActive() &&
    ctx.store.listAutomations().some((current) => current.id === automation.id)
  ) {
    await recordUnevaluableAutomation({ runs: ctx.runs, automation, error })
  }
}

/** A wait goes once its one run has finished, however it ended; true when it went. */
async function removeFinishedWait(
  ctx: AutomationTriggerRunContext,
  automationId: string
): Promise<boolean> {
  if (!ctx.once || !onceRunFinished(ctx.store.listAutomationRuns(automationId))) {
    return false
  }
  try {
    await ctx.once.remove(automationId)
    return true
  } catch (error) {
    console.warn('[automations] could not remove a finished wait:', error)
    return false
  }
}

/**
 * A wait at its deadline runs once, knowing the deadline came first; one with no deadline expires
 * unrun. Claimed in the automation's lane, so an event admitted there first wins and this starts nothing.
 */
export async function runOnceDue(
  ctx: AutomationTriggerRunContext,
  automationId: string,
  now: number
): Promise<void> {
  // A claimed wait starts nothing more, and its launch can hold the lane while it queues for a
  // chat slot; checked again in the lane, so this only spares a wait behind it.
  if (onceClaimed(ctx.store.listAutomationRuns(automationId))) {
    return
  }
  const admitted = await ctx.inLane(automationId, async () => {
    const automation = ctx.store.listAutomations().find((entry) => entry.id === automationId)
    const dueAt = automation ? onceDueAt(automation) : null
    if (
      !automation?.enabled ||
      dueAt === null ||
      dueAt > now ||
      onceClaimed(ctx.store.listAutomationRuns(automationId))
    ) {
      return null
    }
    if (automation.once?.by === undefined) {
      await ctx.once?.expire(automation)
      return null
    }
    const target = ctx.resolveTarget(automation)
    const refusal = await ctx.describeRefusal(target)
    // A refused deadline run claims nothing, so the next tick tries again.
    if (refusal && (await ctx.runs.repeatSkip(automationId, refusal.error, dueAt))) {
      return null
    }
    const run = await ctx.runs.createRun(automation, dueAt, 'scheduled')
    return { automation, run, target }
  })
  if (admitted) {
    await ctx.dispatch(admitted.automation, admitted.run, admitted.target)
  }
}
