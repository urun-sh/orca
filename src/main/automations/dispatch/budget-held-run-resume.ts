import type { AutomationRun } from '../../../shared/automations/history/automation-run'
import type { AutomationTriggerRunContext } from '../automation-trigger-runs'

/**
 * A run the budget lane held when Orca stopped goes back through dispatch, oldest hold first, so
 * the lane holds it again or admits it. Its row keeps `budgetHold` until a launch is about to
 * begin, and a launch that began has cleared it: each held run starts once. Returns the other
 * runs, which restart reconciliation still owns.
 */
export function resumeBudgetHeldRuns(
  ctx: Pick<AutomationTriggerRunContext, 'store' | 'runs' | 'resolveTarget' | 'launch'>
): AutomationRun[] {
  const all = ctx.store.listAutomationRuns()
  const automations = ctx.store.listAutomations()
  const resumed = new Set<string>()
  const held = all
    .filter((run) => run.budgetHold && (run.status === 'pending' || run.status === 'dispatching'))
    .sort((a, b) => (a.budgetHold?.heldAt ?? 0) - (b.budgetHold?.heldAt ?? 0))
  for (const run of held) {
    const automation = automations.find((entry) => entry.id === run.automationId)
    if (!automation) {
      continue
    }
    resumed.add(run.id)
    ctx.launch(automation, run, ctx.resolveTarget(automation), () =>
      ctx.runs.updateRun({ runId: run.id, status: 'pending', budgetHold: run.budgetHold })
    )
  }
  return all.filter((run) => !resumed.has(run.id))
}
