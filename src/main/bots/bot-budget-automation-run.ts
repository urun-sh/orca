// Holds a bot's automation run while its budget lane refuses new turns.
import type { Automation } from '../../shared/automations/automation-definition'
import type {
  AutomationRun,
  AutomationRunBudgetHold
} from '../../shared/automations/history/automation-run'
import {
  botBudgetAdmission,
  type BudgetAdmissionGate,
  type BudgetTurn
} from './bot-budget-admission'

/** A run is a person's when they pressed Run now or did the event that started it; a scheduled run,
 *  and an event no person did (a webhook), spend the bot's budget. A run names no item. */
export function automationRunBudgetTurn(
  botId: string,
  automation: Pick<Automation, 'name'>,
  run: Pick<AutomationRun, 'trigger' | 'triggeredBy'>
): BudgetTurn {
  return {
    botId,
    human: run.trigger === 'manual' || run.triggeredBy?.actorId !== undefined,
    automationName: automation.name
  }
}

/**
 * Resolves once the run may start; its turn is not begun before. A hold is written to the run
 * (`holdBudget`) so a restart re-queues it, and cleared before the turn begins: a run that
 * starts never carries the mark, so a restart cannot start it twice.
 */
export async function awaitAutomationRunBudget(
  botId: string,
  automation: Pick<Automation, 'name'>,
  run: Pick<AutomationRun, 'trigger' | 'triggeredBy' | 'budgetHold'>,
  gate: Pick<BudgetAdmissionGate, 'wait'> = botBudgetAdmission,
  holdBudget?: (hold: AutomationRunBudgetHold | null) => Promise<void>
): Promise<void> {
  let marked = null as Promise<void> | null
  await gate.wait(automationRunBudgetTurn(botId, automation, run), undefined, (reason) => {
    marked = holdBudget?.({ reason, heldAt: run.budgetHold?.heldAt ?? Date.now() }) ?? null
    marked?.catch(() => undefined)
  })
  if (marked || run.budgetHold) {
    await marked
    await holdBudget?.(null)
  }
}
