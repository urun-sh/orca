import { describe, expect, it, vi } from 'vitest'
import type { Automation } from '../../shared/automations/automation-definition'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import {
  latestAutomationOccurrenceAtOrBefore,
  nextAutomationOccurrenceAfter
} from '../../shared/automations/scheduling/automation-schedule-occurrences'
import { runDueAutomations } from './automation-due-runs'
import type { AutomationTriggerRunContext } from './automation-trigger-runs'
import { planAutomationCatchUp } from './automation-catch-up-slots'

const at = (time: string): number => Date.parse(`2026-12-04T${time}Z`)
const everyTwoMinutes = '1-59/2 * * * *'
const everyMinute = '* * * * *'

function automation(overrides: Partial<Automation> = {}): Automation {
  return {
    id: 'automation-pr-shepherd',
    name: 'PR shepherd (2 min)',
    prompt: 'Shepherd pull requests',
    precheck: null,
    agentId: 'claude',
    projectId: 'repo-1',
    executionTargetType: 'local',
    executionTargetId: 'local',
    schedulerOwner: 'local_host_service',
    workspaceMode: 'existing',
    workspaceId: 'repo-1::wt-1',
    baseBranch: null,
    reuseSession: false,
    timezone: 'UTC',
    rrule: everyTwoMinutes,
    dtstart: at('03:45:00'),
    enabled: true,
    nextRunAt: at('03:45:00'),
    missedRunPolicy: 'run_once_within_grace',
    missedRunGraceMinutes: 720,
    createdAt: at('03:00:00'),
    updatedAt: at('03:00:00'),
    ...overrides
  }
}

function runFor(automation: Automation, scheduledFor: number): AutomationRun {
  return {
    id: `run-${scheduledFor}`,
    automationId: automation.id,
    title: `${automation.name} run`,
    scheduledFor,
    status: 'pending',
    trigger: 'scheduled',
    workspaceId: automation.workspaceId,
    workspaceDisplayName: null,
    sessionKind: 'terminal',
    chatSessionId: null,
    terminalSessionId: null,
    terminalPaneKey: null,
    terminalPtyId: null,
    outputSnapshot: null,
    precheckResult: null,
    usage: null,
    error: null,
    startedAt: null,
    dispatchedAt: null,
    createdAt: scheduledFor,
    runNumber: scheduledFor
  }
}

/** A scheduler context over in-memory rows, with the real occurrence math. */
function harness(list: Automation[], existingRuns: AutomationRun[] = []) {
  const runs = [...existingRuns]
  const launched: AutomationRun[] = []
  const pending: Promise<unknown>[] = []
  const ctx: AutomationTriggerRunContext = {
    store: {
      listAutomations: () => list,
      listAutomationRuns: (automationId: string) =>
        runs.filter((run) => run.automationId === automationId),
      getLatestAutomationOccurrence: (entry: Automation, now: number) =>
        latestAutomationOccurrenceAtOrBefore(entry.rrule, entry.dtstart, now, entry.timezone)
    },
    runs: {
      createRun: async (
        entry: Automation,
        scheduledFor: number,
        trigger: AutomationRun['trigger'] = 'scheduled'
      ) => {
        const run = { ...runFor(entry, scheduledFor), trigger }
        runs.push(run)
        return run
      },
      updateRun: async () => {
        throw new Error('a scheduled catch-up never updates a run directly')
      },
      repeatSkip: async () => null,
      foldEvent: async () => null,
      advanceNextRun: async (automationId: string, now = Date.now()) => {
        const entry = list.find((candidate) => candidate.id === automationId)
        if (!entry) {
          throw new Error('Automation not found.')
        }
        entry.nextRunAt = nextAutomationOccurrenceAfter(
          entry.rrule,
          entry.dtstart,
          now,
          entry.timezone
        )
        return entry
      }
    },
    wakeGateDelayMs: 0,
    inLane: <T>(_automationId: string, operation: () => Promise<T>) => operation(),
    describeRefusal: async () => null,
    resolveTarget: () => ({
      ok: true as const,
      cwd: '/repo',
      repo: { id: 'repo-1', path: '/repo', displayName: 'repo', badgeColor: '#fff', addedAt: 1 }
    }),
    dispatch: async () => {
      throw new Error('a scheduled catch-up launches instead of dispatching inline')
    },
    launch: (
      _entry: Automation,
      run: AutomationRun,
      _target: unknown,
      afterCreate?: () => Promise<unknown>
    ) => {
      launched.push(run)
      pending.push(Promise.resolve(afterCreate?.()))
    },
    once: null
  }

  return {
    ctx,
    launched,
    runs,
    async tick(now: number): Promise<void> {
      await runDueAutomations({
        ctx,
        now,
        isActive: () => true,
        captureTarget: (entry) => entry
      })
      await Promise.all(pending.splice(0))
    }
  }
}

describe('automation catch-up after a scheduler stall', () => {
  it('runs every slot missed during the gap, oldest first, each with its own scheduledFor', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))

    expect(scheduler.launched.map((run) => run.scheduledFor)).toEqual([
      at('03:45:00'),
      at('03:47:00'),
      at('03:49:00')
    ])
    expect(scheduler.launched.every((run) => run.trigger === 'scheduled')).toBe(true)
    expect(entry.nextRunAt).toBe(at('03:51:00'))
  })

  it('does not repeat a catch-up slot on the next tick', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))
    await scheduler.tick(at('03:50:30'))
    expect(scheduler.launched).toHaveLength(3)

    await scheduler.tick(at('03:52:30'))
    expect(scheduler.launched.map((run) => run.scheduledFor)).toEqual([
      at('03:45:00'),
      at('03:47:00'),
      at('03:49:00'),
      at('03:51:00')
    ])
  })

  it('resumes a crashed catch-up from persisted rows instead of replaying them', async () => {
    const entry = automation()
    // A crash after the first two runs were written, before nextRunAt advanced.
    const scheduler = harness(
      [entry],
      [runFor(entry, at('03:45:00')), runFor(entry, at('03:47:00'))]
    )

    await scheduler.tick(at('03:50:30'))

    expect(scheduler.launched.map((run) => run.scheduledFor)).toEqual([at('03:49:00')])
    expect(entry.nextRunAt).toBe(at('03:51:00'))
  })

  it('dispatches one run on an on-time tick', async () => {
    const entry = automation({ nextRunAt: at('03:47:00') })
    const scheduler = harness([entry])

    await scheduler.tick(at('03:47:00.500'))

    expect(scheduler.launched.map((run) => run.scheduledFor)).toEqual([at('03:47:00')])
    expect(entry.nextRunAt).toBe(at('03:49:00'))
  })

  it('bounds a long catch-up to the newest 10 slots and logs the 15 dropped with the oldest', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const entry = automation({
      rrule: everyMinute,
      dtstart: at('03:00:00'),
      nextRunAt: at('03:00:00')
    })
    const scheduler = harness([entry])

    await scheduler.tick(at('03:24:30'))

    expect(scheduler.launched.map((run) => run.scheduledFor)).toEqual(
      Array.from({ length: 10 }, (_, index) => at(`03:${15 + index}:00`))
    )
    expect(entry.nextRunAt).toBe(at('03:25:00'))
    const logged = warn.mock.calls.map((call) => call.join(' ')).join('\n')
    expect(logged).toContain(entry.name)
    expect(logged).toContain('dropped 15')
    expect(logged).toContain(new Date(at('03:00:00')).toISOString())
    warn.mockRestore()
  })

  it('keeps the newest slots when a gap is too long to count', () => {
    const plan = planAutomationCatchUp({
      firstDue: at('03:00:00'),
      latestDue: at('03:25:00'),
      existingRuns: [],
      previousOccurrence: (atOrBefore) =>
        latestAutomationOccurrenceAtOrBefore(everyMinute, at('03:00:00'), atOrBefore, 'UTC'),
      limit: 10,
      scanLimit: 12
    })

    expect(plan.truncated).toBe(true)
    expect(plan.slots).toEqual(Array.from({ length: 10 }, (_, index) => at(`03:${16 + index}:00`)))
    expect(plan.oldestDropped).toBe(at('03:14:00'))
    expect(plan.dropped).toBe(2)
  })

  it('leaves a disabled automation alone', async () => {
    const entry = automation({ enabled: false })
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))

    expect(scheduler.launched).toEqual([])
    expect(entry.nextRunAt).toBe(at('03:45:00'))
  })
})
