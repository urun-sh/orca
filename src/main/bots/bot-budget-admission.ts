// Budget admission for new agent turns a person did not start. A turn the bot's budget lane refuses
// is held, not dropped: it is re-checked every minute and when the decision file's mtime moves, and
// released in arrival order once admitted. A running turn is never asked about: only turns not yet
// begun come here.
import { startSpan } from '../observability/tracer'
import {
  BudgetAdmissionReader,
  budgetAdmissionFilePath,
  decideBudgetAdmission,
  type BudgetTurn,
  type BudgetVerdict
} from './bot-budget-admission-file'

export type { BudgetTurn } from './bot-budget-admission-file'

export const BUDGET_RECHECK_MS = 60_000
const BUDGET_MTIME_POLL_MS = 5_000

type Hold = {
  turn: BudgetTurn
  since: number
  reason: string
  onAdmit: () => void
}

type Deps = {
  path?: () => string
  now?: () => number
  log?: (line: string) => void
  span?: (attributes: Record<string, string | number>) => void
}

export class BudgetAdmissionGate {
  private readonly reader: BudgetAdmissionReader
  private readonly holds = new Map<string, Hold>()
  private timer: NodeJS.Timeout | null = null
  private lastRecheckAt = 0
  private lastMtime: number | null = null
  private sequence = 0

  constructor(private readonly deps: Deps = {}) {
    this.reader = new BudgetAdmissionReader({
      path: deps.path ?? (() => budgetAdmissionFilePath()),
      now: () => this.now(),
      log: (line) => this.log(line)
    })
  }

  /** Admit or hold now, without recording anything. */
  verdict(turn: BudgetTurn): BudgetVerdict {
    const decision = this.reader.read()
    return decision ? decideBudgetAdmission(decision, turn) : { admit: true, why: 'fail open' }
  }

  /**
   * True when `turn` is held: `onAdmit` runs once the lane admits it, and a later call under the
   * same `key` asks again. False when it is admitted now. A held key stays one hold however often
   * it is asked.
   */
  hold(key: string, turn: BudgetTurn, onAdmit: () => void): boolean {
    const verdict = this.verdict(turn)
    const held = this.holds.get(key)
    if (verdict.admit) {
      if (held) {
        this.release(key, held, verdict.why)
      }
      return false
    }
    if (held) {
      held.onAdmit = onAdmit
      return true
    }
    this.holds.set(key, { turn, since: this.now(), reason: verdict.why, onAdmit })
    this.log(`[budget-admission] holding a new turn for bot ${turn.botId}: ${verdict.why}`)
    this.arm()
    return true
  }

  /** Resolves once the lane admits `turn`; `onHold` gets why it was held. A cancelled wait rejects. */
  wait(turn: BudgetTurn, signal?: AbortSignal, onHold?: (reason: string) => void): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason)
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const key = `wait:${++this.sequence}`
    const onAbort = (): void => {
      this.holds.delete(key)
      this.disarmIfIdle()
      reject(signal!.reason)
    }
    if (!this.hold(key, turn, () => resolve())) {
      resolve()
      return promise
    }
    onHold?.(this.holds.get(key)?.reason ?? '')
    signal?.addEventListener('abort', onAbort, { once: true })
    return promise.finally(() => signal?.removeEventListener('abort', onAbort))
  }

  /** Re-asks every hold in arrival order; the timer calls it, and tests may. */
  recheck(): void {
    this.lastRecheckAt = this.now()
    this.lastMtime = this.reader.mtimeMs()
    for (const [key, held] of Array.from(this.holds)) {
      const verdict = this.verdict(held.turn)
      if (verdict.admit) {
        this.release(key, held, verdict.why)
      }
    }
    this.disarmIfIdle()
  }

  private release(key: string, held: Hold, why: string): void {
    this.holds.delete(key)
    const heldMs = this.now() - held.since
    this.log(
      `[budget-admission] released a turn for bot ${held.turn.botId} after ${heldMs}ms: ${why}`
    )
    this.emitSpan({
      kind: 'agent-session',
      'budget.bot_id': held.turn.botId,
      'budget.reason': held.reason,
      'budget.held_ms': heldMs
    })
    try {
      held.onAdmit()
    } catch (error) {
      this.log(`[budget-admission] releasing a held turn failed: ${String(error)}`)
    }
  }

  private arm(): void {
    if (this.timer) {
      return
    }
    this.lastRecheckAt = this.now()
    this.lastMtime = this.reader.mtimeMs()
    this.timer = setInterval(() => {
      const mtime = this.reader.mtimeMs()
      if (mtime !== this.lastMtime || this.now() - this.lastRecheckAt >= BUDGET_RECHECK_MS) {
        this.recheck()
      }
    }, BUDGET_MTIME_POLL_MS)
    this.timer.unref?.()
  }

  private disarmIfIdle(): void {
    if (this.holds.size === 0 && this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  private emitSpan(attributes: Record<string, string | number>): void {
    if (this.deps.span) {
      this.deps.span(attributes)
      return
    }
    startSpan('agentSession.budget-hold', { attributes }).end()
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now()
  }

  private log(line: string): void {
    ;(this.deps.log ?? console.warn)(line)
  }
}

export const botBudgetAdmission = new BudgetAdmissionGate()
