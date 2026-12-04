import { describe, expect, it, vi } from 'vitest'
import {
  AUTOMATION_RUN_RECOVERY_NOTE,
  type AutomationRun
} from '../../../shared/automations/history/automation-run'
import type { Automation } from '../../../shared/automations/automation-definition'
import { getDefaultPersistedState } from '../../../shared/orca-profiles/constants'
import {
  createAutomationRun,
  updateAutomationRun,
  type AutomationRunOperations
} from './automation-run-operations'

const SCHEDULED_FOR = Date.UTC(2026, 11, 3, 0, 0, 0)

function fixtureAutomation(): Automation {
  return {
    id: 'automation-1',
    name: 'Nightly triage',
    prompt: 'Check the flaky tests.',
    precheck: null,
    agentId: 'claude',
    projectId: 'repo-1',
    executionTargetType: 'local',
    executionTargetId: 'local',
    schedulerOwner: 'local_host_service',
    workspaceMode: 'existing',
    workspaceId: 'workspace-1',
    baseBranch: null,
    reuseSession: false,
    timezone: 'UTC',
    rrule: 'FREQ=DAILY',
    dtstart: 0,
    enabled: true,
    nextRunAt: 0,
    missedRunPolicy: 'run_once_within_grace',
    missedRunGraceMinutes: 60,
    createdAt: 0,
    updatedAt: 0
  }
}

function fixtureOperations(): AutomationRunOperations {
  const state = getDefaultPersistedState('/home/test')
  state.automations = [fixtureAutomation()]
  return {
    state,
    flush: () => {},
    recordManualRun: () => {},
    getWorkspaceDisplayName: () => 'Nightly workspace'
  }
}

function completion(run: AutomationRun, content: string) {
  return {
    runId: run.id,
    automationId: run.automationId,
    scheduledFor: run.scheduledFor,
    trigger: run.trigger,
    status: 'completed' as const,
    outputSnapshot: {
      format: 'plain_text' as const,
      content,
      capturedAt: SCHEDULED_FOR + 1,
      truncated: false
    },
    error: null
  }
}

describe('updateAutomationRun', () => {
  it('recreates a vanished run row with the completion instead of dropping it', () => {
    const operations = fixtureOperations()
    const automation = operations.state.automations[0]
    const run = createAutomationRun(operations, automation, SCHEDULED_FOR, 'scheduled')
    updateAutomationRun(operations, { runId: run.id, status: 'dispatched' })
    // The observed failure: the row is gone before the finaliser writes the completion.
    operations.state.automationRuns = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    let completed: AutomationRun | undefined
    expect(() => {
      completed = updateAutomationRun(operations, completion(run, 'all tests green'))
    }).not.toThrow()

    expect(operations.state.automationRuns).toHaveLength(1)
    const recreated = operations.state.automationRuns[0]
    expect(recreated.id).toBe(run.id)
    expect(recreated.automationId).toBe(automation.id)
    expect(recreated.scheduledFor).toBe(SCHEDULED_FOR)
    expect(recreated.status).toBe('completed')
    expect(recreated.outputSnapshot?.content).toBe('all tests green')
    expect(recreated.recoveryNote).toBe(AUTOMATION_RUN_RECOVERY_NOTE)
    expect(completed?.recoveryNote).toBe(AUTOMATION_RUN_RECOVERY_NOTE)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })

  it('updates the existing row in place without adding a duplicate', () => {
    const operations = fixtureOperations()
    const automation = operations.state.automations[0]
    const run = createAutomationRun(operations, automation, SCHEDULED_FOR, 'scheduled')
    updateAutomationRun(operations, { runId: run.id, status: 'dispatched' })

    const completed = updateAutomationRun(operations, completion(run, 'all tests green'))

    expect(operations.state.automationRuns).toHaveLength(1)
    expect(completed.id).toBe(run.id)
    expect(completed.status).toBe('completed')
    expect(completed.outputSnapshot?.content).toBe('all tests green')
    expect(completed.recoveryNote).toBeUndefined()
  })
})
