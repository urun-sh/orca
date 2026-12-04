import {
  AUTOMATION_RUN_RECOVERY_NOTE,
  type AutomationDispatchResult,
  type AutomationRun,
  type AutomationRunTrigger
} from '../../../shared/automations/history/automation-run'
import {
  nextAutomationRunNumber,
  pruneAutomationRuns
} from '../../../shared/automations/history/automation-run-retention'
import {
  normalizeAutomationPrecheckResult,
  normalizeAutomationRunOutputSnapshot,
  normalizeAutomationRunTerminalPaneKey,
  normalizeAutomationRunTerminalPtyId,
  normalizeAutomationRunWorkspaceDisplayName
} from './automation-context-migration'
import type { AutomationRunOperations } from './automation-run-operations'
import { touchAutomation } from './automation-run-occurrence-folding'

/** Mirrors createAutomationRun's identity: event runs are keyed by their event, others by their slot. */
export function matchesRunIdentity(
  run: AutomationRun,
  automationId: string,
  scheduledFor: number,
  trigger: AutomationRunTrigger
): boolean {
  return (
    run.automationId === automationId &&
    run.scheduledFor === scheduledFor &&
    (trigger === 'event' ? run.trigger === 'event' : run.trigger !== 'event')
  )
}

/** The row this result targets: by id first, then by the key the dispatcher created it under. */
export function findRunIndexForResult(
  runs: readonly AutomationRun[],
  result: AutomationDispatchResult
): number {
  const byId = runs.findIndex((entry) => entry.id === result.runId)
  const automationId = result.automationId
  const scheduledFor = result.scheduledFor
  if (byId !== -1 || automationId === undefined || scheduledFor === undefined) {
    return byId
  }
  return runs.findIndex((entry) =>
    matchesRunIdentity(entry, automationId, scheduledFor, result.trigger ?? 'scheduled')
  )
}

/** Keep a completion whose row vanished: recreate it under the key the dispatcher used. */
export function recreateMissingAutomationRun(
  operations: AutomationRunOperations,
  result: AutomationDispatchResult,
  automationId: string,
  scheduledFor: number,
  now: number
): AutomationRun {
  const automation = operations.state.automations.find((entry) => entry.id === automationId)
  const runNumber = nextAutomationRunNumber(
    (operations.state.automationRuns ?? []).filter((run) => run.automationId === automationId)
  )
  const workspaceId = result.workspaceId ?? automation?.workspaceId ?? null
  const run: AutomationRun = {
    id: result.runId,
    automationId,
    runNumber,
    runContext: automation?.runContext ?? null,
    sourceContext: automation?.sourceContext ?? null,
    title: `${automation?.name ?? 'Automation'} run ${runNumber}`,
    scheduledFor,
    status: result.status,
    trigger: result.trigger ?? 'scheduled',
    workspaceId,
    workspaceDisplayName:
      normalizeAutomationRunWorkspaceDisplayName(result.workspaceDisplayName ?? null) ??
      operations.getWorkspaceDisplayName(workspaceId),
    sessionKind: result.sessionKind ?? (automation?.bot ? 'chat' : 'terminal'),
    chatSessionId: result.chatSessionId ?? null,
    terminalSessionId: result.terminalSessionId ?? null,
    terminalPaneKey: normalizeAutomationRunTerminalPaneKey(result.terminalPaneKey ?? null),
    terminalPtyId: normalizeAutomationRunTerminalPtyId(result.terminalPtyId ?? null),
    outputSnapshot: normalizeAutomationRunOutputSnapshot(result.outputSnapshot ?? null),
    precheckResult: normalizeAutomationPrecheckResult(result.precheckResult ?? null),
    usage: result.usage ?? null,
    error: result.error ?? null,
    ...(result.errorCode
      ? {
          errorCode: result.errorCode,
          ...(result.errorParams ? { errorParams: result.errorParams } : {})
        }
      : {}),
    startedAt: result.dispatchedAt ?? now,
    dispatchedAt: result.dispatchedAt ?? null,
    createdAt: now,
    ...(result.launchedAt !== undefined ? { launchedAt: result.launchedAt } : {}),
    ...(result.handledInTurn ? { handledInTurn: true as const } : {}),
    recoveryNote: AUTOMATION_RUN_RECOVERY_NOTE
  }
  operations.state.automationRuns = pruneAutomationRuns([
    ...(operations.state.automationRuns ?? []),
    run
  ])
  operations.recordAutomationRunsMutation?.(operations.state.automationRuns)
  touchAutomation(operations.state, automationId, now)
  operations.flush()
  console.warn(
    `[automations] recreated run ${result.runId} for automation ${automationId} at ${scheduledFor}: its row was gone when the finaliser persisted the completion.`
  )
  return run
}
