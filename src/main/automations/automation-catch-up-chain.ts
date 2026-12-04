import type { Automation } from '../../shared/automations/automation-definition'
import {
  isFinalAutomationRunStatus,
  type AutomationRun,
  type AutomationRunStatus
} from '../../shared/automations/history/automation-run'

/** A catch-up run still in flight this long is treated as hung; the rest of its chain is dropped. */
export const AUTOMATION_CATCH_UP_CHAIN_STALL_MS = 30 * 60 * 1000

export type AutomationCatchUpChainEffects = {
  /** Runs the slot when it still should run; null when grace or a refusal handled it without a run. */
  launch: (scheduledFor: number) => Promise<AutomationRun | null>
  /** Moves the persisted schedule past `through`, so the slots left behind never run. */
  advance: (through: number) => Promise<unknown>
}

export type AutomationCatchUpChainStart = {
  automation: Automation
  /** Oldest first, at least two: a single due slot stays a plain scheduled run. */
  slots: number[]
  /** Slots already dropped by the per-tick cap. */
  dropped: number
  oldestDropped: number | null
  truncated: boolean
  /** The newest slot this chain was planned through. */
  advanceThrough: number
  now: number
  effects: AutomationCatchUpChainEffects
}

type Chain = Omit<AutomationCatchUpChainStart, 'slots' | 'now'> & {
  queue: number[]
  currentRunId: string | null
  startedAt: number
}

/**
 * Runs one automation's catch-up slots one at a time: the next starts only when the previous run
 * reports a final status, and a tick that finds a chain in flight attaches instead of starting a
 * second one. A failed or hung run drops whatever is left and reports it in one line.
 */
export class AutomationCatchUpChains {
  private readonly chains = new Map<string, Chain>()
  private readonly readRun: (automationId: string, runId: string) => AutomationRun | null
  private readonly warn: (message: string) => void
  private readonly now: () => number

  constructor(deps: {
    readRun: (automationId: string, runId: string) => AutomationRun | null
    warn: (message: string) => void
    now?: () => number
  }) {
    this.readRun = deps.readRun
    this.warn = deps.warn
    this.now = deps.now ?? Date.now
  }

  isActive(automationId: string): boolean {
    return this.chains.has(automationId)
  }

  async start(input: AutomationCatchUpChainStart): Promise<void> {
    const chain: Chain = {
      automation: input.automation,
      dropped: input.dropped,
      oldestDropped: input.oldestDropped,
      truncated: input.truncated,
      advanceThrough: input.advanceThrough,
      effects: input.effects,
      queue: [...input.slots],
      currentRunId: null,
      startedAt: input.now
    }
    this.chains.set(input.automation.id, chain)
    try {
      await this.pump(chain)
    } catch (error) {
      this.chains.delete(input.automation.id)
      throw error
    }
  }

  /** A tick found this chain: settle a finished run, abandon a hung one, otherwise attach. */
  async observe(automationId: string, now: number): Promise<void> {
    const chain = this.chains.get(automationId)
    if (!chain) {
      return
    }
    if (chain.currentRunId !== null) {
      const run = this.readRun(automationId, chain.currentRunId)
      if (!run || isFinalAutomationRunStatus(run.status)) {
        await this.settle(chain, run?.status ?? 'dispatch_failed')
        return
      }
    }
    if (now - chain.startedAt >= AUTOMATION_CATCH_UP_CHAIN_STALL_MS) {
      await this.abandonChain(chain)
      return
    }
    if (chain.currentRunId === null && chain.queue.length > 0) {
      await this.pump(chain)
    }
  }

  /** The same completion signal a normal run produces: a final status for this chain's run. */
  async onRunSettled(
    automationId: string,
    runId: string,
    status: AutomationRunStatus
  ): Promise<void> {
    const chain = this.chains.get(automationId)
    if (!chain || chain.currentRunId !== runId) {
      return
    }
    await this.settle(chain, status)
  }

  /** Drops a chain the automation no longer owns, such as one disabled mid-chain. */
  async abandon(automationId: string): Promise<void> {
    const chain = this.chains.get(automationId)
    if (chain) {
      await this.abandonChain(chain)
    }
  }

  /** Host shutdown: forget chains without writing the schedule; a restart replans from rows. */
  dispose(): void {
    this.chains.clear()
  }

  private async settle(chain: Chain, status: AutomationRunStatus): Promise<void> {
    chain.currentRunId = null
    if (status !== 'completed') {
      await this.abandonChain(chain)
      return
    }
    if (chain.queue.length > 0) {
      await this.pump(chain)
      return
    }
    this.chains.delete(chain.automation.id)
    this.report(chain)
  }

  private async pump(chain: Chain): Promise<void> {
    while (chain.queue.length > 0) {
      const scheduledFor = chain.queue.shift()
      if (scheduledFor === undefined) {
        break
      }
      let run: AutomationRun | null
      try {
        run = await chain.effects.launch(scheduledFor)
      } catch (error) {
        // Put it back so the next tick replans it; the persisted schedule was never advanced.
        chain.queue.unshift(scheduledFor)
        throw error
      }
      if (run) {
        chain.currentRunId = run.id
        chain.startedAt = this.now()
        return
      }
    }
    this.chains.delete(chain.automation.id)
    this.report(chain)
  }

  private async abandonChain(chain: Chain): Promise<void> {
    this.chains.delete(chain.automation.id)
    const dropped = chain.dropped + chain.queue.length
    const oldest = chain.queue[0] ?? null
    const oldestDropped =
      chain.oldestDropped === null
        ? oldest
        : oldest === null
          ? chain.oldestDropped
          : Math.min(chain.oldestDropped, oldest)
    this.reportDropped(chain, dropped, oldestDropped)
    chain.queue = []
    await chain.effects.advance(chain.advanceThrough)
  }

  private report(chain: Chain): void {
    if (chain.dropped > 0) {
      this.reportDropped(chain, chain.dropped, chain.oldestDropped)
    }
  }

  private reportDropped(chain: Chain, dropped: number, oldestDropped: number | null): void {
    if (dropped === 0 || oldestDropped === null) {
      return
    }
    this.warn(
      `[automations] dropped ${dropped}${chain.truncated ? '+' : ''} missed slots for "${chain.automation.name}" (${chain.automation.id}); oldest dropped ${new Date(oldestDropped).toISOString()}`
    )
  }
}

/** The registry a scheduler service holds; the class below implements it. */
export type CatchUpChains = AutomationCatchUpChains

/** One chain registry per service, reading run rows from the store it schedules. */
export function createAutomationCatchUpChains(store: {
  listAutomationRuns: (automationId?: string) => AutomationRun[]
}): AutomationCatchUpChains {
  return new AutomationCatchUpChains({
    readRun: (automationId, runId) =>
      store.listAutomationRuns(automationId).find((entry) => entry.id === runId) ?? null,
    warn: (message) => console.warn(message)
  })
}
