// Holds a bot's automation run while its budget lane refuses new turns.
import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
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

/** Resolves once the run may start; its turn is not begun before. */
export function awaitAutomationRunBudget(
  botId: string,
  automation: Pick<Automation, 'name'>,
  run: Pick<AutomationRun, 'trigger' | 'triggeredBy'>,
  gate: Pick<BudgetAdmissionGate, 'wait'> = botBudgetAdmission
): Promise<void> {
  return gate.wait(automationRunBudgetTurn(botId, automation, run))
}
