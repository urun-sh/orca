import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Automation } from '../../shared/automations/automation-definition'
import type {
  AutomationRun,
  AutomationRunStatus
} from '../../shared/automations/history/automation-run'
import {
  latestAutomationOccurrenceAtOrBefore,
  nextAutomationOccurrenceAfter
} from '../../shared/automations/scheduling/automation-schedule-occurrences'
import { runDueAutomations } from './automation-due-runs'
import type { AutomationTriggerRunContext } from './automation-trigger-runs'
import { planAutomationCatchUp } from './automation-catch-up-slots'
import {
  AUTOMATION_CATCH_UP_CHAIN_STALL_MS,
  AutomationCatchUpChains
} from './automation-catch-up-chain'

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

/** A scheduler context over in-memory rows, with the real occurrence math and chain manager. */
function harness(list: Automation[], existingRuns: AutomationRun[] = []) {
  const runs = [...existingRuns]
  const launched: AutomationRun[] = []
  const pending: Promise<unknown>[] = []
  const warnings: string[] = []
  const catchUp = new AutomationCatchUpChains({
    readRun: (automationId, runId) =>
      runs.find((run) => run.automationId === automationId && run.id === runId) ?? null,
    warn: (message) => warnings.push(message),
    now: () => Date.now()
  })
  const ctx: AutomationTriggerRunContext = {
    store: {
      listAutomations: () => list,
      listAutomationRuns: (automationId) => runs.filter((run) => run.automationId === automationId),
      getLatestAutomationOccurrence: (entry: Automation, now: number) =>
        latestAutomationOccurrenceAtOrBefore(entry.rrule, entry.dtstart, now, entry.timezone)
    },
    runs: {
      createRun: async (
        entry: Automation,
        scheduledFor: number,
        trigger: AutomationRun['trigger'] = 'scheduled'
      ) => {
        const existing = runs.find(
          (run) =>
            run.automationId === entry.id &&
            run.trigger !== 'event' &&
            run.scheduledFor === scheduledFor
        )
        if (existing) {
          return existing
        }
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
    once: null,
    catchUp
  }

  return {
    ctx,
    launched,
    warnings,
    async tick(now: number): Promise<void> {
      vi.setSystemTime(now)
      await runDueAutomations({
        ctx,
        now,
        isActive: () => true,
        captureTarget: (entry) => entry
      })
      await Promise.all(pending.splice(0))
    },
    /** The same final status the completion watcher hands markDispatchResult. */
    async complete(run: AutomationRun, status: AutomationRunStatus = 'completed'): Promise<void> {
      const current = runs.find((entry) => entry.id === run.id)
      if (!current) {
        throw new Error('Run not found.')
      }
      current.status = status
      await catchUp.onRunSettled(run.automationId, run.id, status)
      await Promise.all(pending.splice(0))
    }
  }
}

const scheduledFor = (runs: readonly AutomationRun[]): number[] =>
  runs.map((run) => run.scheduledFor)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('automation catch-up after a scheduler stall', () => {
  it('starts each catch-up run only after the previous one completes', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))
    expect(scheduledFor(scheduler.launched)).toEqual([at('03:45:00')])

    await scheduler.complete(scheduler.launched[0])
    expect(scheduledFor(scheduler.launched)).toEqual([at('03:45:00'), at('03:47:00')])

    await scheduler.complete(scheduler.launched[1])
    expect(scheduledFor(scheduler.launched)).toEqual([
      at('03:45:00'),
      at('03:47:00'),
      at('03:49:00')
    ])

    await scheduler.complete(scheduler.launched[2])
    expect(scheduledFor(scheduler.launched)).toEqual([
      at('03:45:00'),
      at('03:47:00'),
      at('03:49:00')
    ])
    expect(entry.nextRunAt).toBe(at('03:51:00'))
  })

  it('does not repeat a finished catch-up slot on the next tick', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))
    await scheduler.complete(scheduler.launched[0])
    await scheduler.complete(scheduler.launched[1])
    await scheduler.complete(scheduler.launched[2])

    await scheduler.tick(at('03:50:30'))
    expect(scheduledFor(scheduler.launched)).toEqual([
      at('03:45:00'),
      at('03:47:00'),
      at('03:49:00')
    ])

    await scheduler.tick(at('03:52:30'))
    expect(scheduledFor(scheduler.launched)).toEqual([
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

    expect(scheduledFor(scheduler.launched)).toEqual([at('03:49:00')])
    expect(entry.nextRunAt).toBe(at('03:51:00'))
  })

  it('dispatches one run on an on-time tick', async () => {
    const entry = automation({ nextRunAt: at('03:47:00') })
    const scheduler = harness([entry])

    await scheduler.tick(at('03:47:00.500'))

    expect(scheduledFor(scheduler.launched)).toEqual([at('03:47:00')])
    expect(entry.nextRunAt).toBe(at('03:49:00'))
  })

  it('caps a long catch-up at the newest 3 and logs the 2 dropped with the oldest', async () => {
    const entry = automation({
      rrule: everyMinute,
      dtstart: at('03:00:00'),
      nextRunAt: at('03:00:00')
    })
    const scheduler = harness([entry])

    await scheduler.tick(at('03:04:30'))
    expect(scheduledFor(scheduler.launched)).toEqual([at('03:02:00')])
    await scheduler.complete(scheduler.launched[0])
    await scheduler.complete(scheduler.launched[1])
    await scheduler.complete(scheduler.launched[2])

    expect(scheduledFor(scheduler.launched)).toEqual([
      at('03:02:00'),
      at('03:03:00'),
      at('03:04:00')
    ])
    expect(entry.nextRunAt).toBe(at('03:05:00'))
    const logged = scheduler.warnings.join('\n')
    expect(logged).toContain(entry.name)
    expect(logged).toContain('dropped 2')
    expect(logged).toContain(new Date(at('03:00:00')).toISOString())
  })

  it('drops the rest of a chain whose run never completes', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))
    expect(scheduledFor(scheduler.launched)).toEqual([at('03:45:00')])

    // A run that never reports a terminal status leaves the chain in flight.
    await scheduler.tick(at('03:50:30') + AUTOMATION_CATCH_UP_CHAIN_STALL_MS + 60_000)

    expect(scheduledFor(scheduler.launched)).toEqual([at('03:45:00')])
    const logged = scheduler.warnings.join('\n')
    expect(logged).toContain('dropped 2')
    expect(logged).toContain(new Date(at('03:47:00')).toISOString())
  })

  it('stops the chain and drops the rest when a catch-up run fails', async () => {
    const entry = automation()
    const scheduler = harness([entry])

    await scheduler.tick(at('03:50:30'))
    await scheduler.complete(scheduler.launched[0], 'dispatch_failed')

    expect(scheduledFor(scheduler.launched)).toEqual([at('03:45:00')])
    const logged = scheduler.warnings.join('\n')
    expect(logged).toContain('dropped 2')
    expect(logged).toContain(new Date(at('03:47:00')).toISOString())
    expect(entry.nextRunAt).toBe(at('03:51:00'))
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

describe('a wait whose chat launch queues at the new-chat admission cap', () => {
  /** Settles to 'stalled' when `pass` is still pending after `ms` of real time. */
  const settlesWithin = (pass: Promise<void>, ms: number): Promise<'settled' | 'stalled'> =>
    Promise.race([
      pass.then(() => 'settled' as const),
      new Promise<'stalled'>((resolve) => setTimeout(() => resolve('stalled'), ms))
    ])

  it('never holds the due pass, so the reaper and other schedules still run', async () => {
    // 2026-12-09: a wait's queued chat held the pass 09:00-18:28Z and the hourly reaper never ran.
    const wait = automation({
      id: 'automation-wait',
      name: 'Wait for CI',
      // Its own run id: the harness names runs by their scheduled time.
      once: { by: at('08:59:30') },
      nextRunAt: at('08:59:30')
    })
    const reaper = automation({
      id: 'automation-reaper',
      name: 'Reap idle ACPs',
      rrule: everyMinute,
      dtstart: at('09:00:00'),
      nextRunAt: at('09:00:00')
    })
    const scheduler = harness([wait, reaper])
    const queued = vi.fn((): Promise<void> => new Promise(() => {}))
    scheduler.ctx.dispatch = queued
    // The queued launch holds the wait's lane, as the real dispatch does until its chat starts.
    const inLane = scheduler.ctx.inLane
    scheduler.ctx.inLane = (automationId, operation) =>
      queued.mock.calls.length > 0 && automationId === wait.id
        ? new Promise(() => {})
        : inLane(automationId, operation)

    expect(await settlesWithin(scheduler.tick(at('09:00:00')), 1_000)).toBe('settled')
    await vi.waitFor(() => expect(queued).toHaveBeenCalledTimes(1))
    expect(scheduledFor(scheduler.launched)).toEqual([at('09:00:00')])

    await scheduler.complete(scheduler.launched[0])
    expect(await settlesWithin(scheduler.tick(at('09:01:00')), 1_000)).toBe('settled')
    expect(queued).toHaveBeenCalledTimes(1)
    expect(scheduledFor(scheduler.launched)).toEqual([at('09:00:00'), at('09:01:00')])
  })
})
