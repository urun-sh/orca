// The budget lane's decision file, written by the factory every sync and only read here, and the
// rules that turn it into admit or hold for one new agent turn.
import { statSync, readFileSync } from 'node:fs'
import * as z from 'zod'

export const BUDGET_ADMISSION_FILE_ENV = 'ORCA_BUDGET_ADMISSION_FILE'
export const DEFAULT_BUDGET_ADMISSION_FILE = '/data/orca/bots/surface/state/budget-admission.json'
/** A decision older than this is not trusted: its writer is down, so every turn is admitted. */
export const BUDGET_ADMISSION_STALE_MS = 10 * 60_000
/** Fail-open reasons are logged at most this often. */
const FAIL_OPEN_LOG_MS = 10 * 60_000

type BudgetFloor = 'none' | 'p0_degraded' | 'human_only'

export type BudgetAdmissionDecision = {
  floor: BudgetFloor
  at: number
  p0Items: ReadonlySet<number>
  guard: RegExp | null
  bots: ReadonlyMap<string, { admit: boolean; level: string; reason: string }>
}

/** What decides one new turn: whose budget lane it spends, and where it came from. */
export type BudgetTurn = {
  botId: string
  /** Started by a person: the owner or anyone (a Slack message, chat input, an item comment). */
  human: boolean
  automationName?: string
  itemNumbers?: readonly number[]
}

export type BudgetVerdict = { admit: true; why: string } | { admit: false; why: string }

export function budgetAdmissionFilePath(env: NodeJS.ProcessEnv = process.env): string {
  return env[BUDGET_ADMISSION_FILE_ENV]?.trim() || DEFAULT_BUDGET_ADMISSION_FILE
}

const BudgetAdmissionFile = z.object({
  version: z.literal(1),
  at: z.string().refine((value) => !Number.isNaN(Date.parse(value))),
  floor: z.enum(['none', 'p0_degraded', 'human_only']),
  p0_items: z.array(z.number().int()).default([]),
  guard_pattern: z.string().nullish(),
  bots: z.record(
    z.string(),
    z.object({
      admit: z.boolean(),
      level: z.string().optional(),
      reason: z.string().optional()
    })
  )
})

/** A usable version 1 decision, or why the file is not one: the caller fails open. */
export function parseBudgetAdmission(text: string): BudgetAdmissionDecision | string {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return 'malformed json'
  }
  const parsed = BudgetAdmissionFile.safeParse(json)
  if (!parsed.success) {
    return `malformed: ${parsed.error.issues[0]?.path.join('.') || 'not an object'}`
  }
  const file = parsed.data
  let guard: RegExp | null = null
  if (file.guard_pattern) {
    try {
      guard = new RegExp(file.guard_pattern)
    } catch {
      return 'malformed: guard_pattern'
    }
  }
  return {
    floor: file.floor,
    at: Date.parse(file.at),
    p0Items: new Set(file.p0_items),
    guard,
    bots: new Map(
      Object.entries(file.bots).map(([id, bot]) => [
        id,
        { admit: bot.admit, level: bot.level ?? '', reason: bot.reason ?? '' }
      ])
    )
  }
}

/** The six rules, in the CEO's order. The caller has already failed open on an unusable file. */
export function decideBudgetAdmission(
  decision: BudgetAdmissionDecision,
  turn: BudgetTurn
): BudgetVerdict {
  if (turn.human) {
    return { admit: true, why: 'human' }
  }
  if (turn.automationName !== undefined && decision.guard?.test(turn.automationName)) {
    return { admit: true, why: 'guard automation' }
  }
  if (decision.floor === 'human_only') {
    return { admit: false, why: 'floor human_only' }
  }
  if (turn.itemNumbers?.some((number) => decision.p0Items.has(number))) {
    return { admit: true, why: 'p0 item' }
  }
  const bot = decision.bots.get(turn.botId)
  if (!bot) {
    return { admit: true, why: 'bot not in file' }
  }
  return bot.admit
    ? { admit: true, why: 'admit' }
    : { admit: false, why: `budget ${bot.level || 'paused'}${bot.reason ? `: ${bot.reason}` : ''}` }
}

/** Reads the decision file, re-parsing only when its mtime or size moves. */
export class BudgetAdmissionReader {
  private cached: {
    mtimeMs: number
    size: number
    parsed: BudgetAdmissionDecision | string
  } | null = null
  private lastFailOpenLog = Number.NEGATIVE_INFINITY

  constructor(
    private readonly deps: {
      path: () => string
      now: () => number
      log: (line: string) => void
    }
  ) {}

  /** The file's mtime, or null while it cannot be read. */
  mtimeMs(): number | null {
    try {
      return statSync(this.deps.path()).mtimeMs
    } catch {
      return null
    }
  }

  /** The usable decision, or null (after one log line per 10 minutes) when the turn fails open. */
  read(): BudgetAdmissionDecision | null {
    const path = this.deps.path()
    let parsed: BudgetAdmissionDecision | string
    try {
      const stat = statSync(path)
      if (!this.cached || this.cached.mtimeMs !== stat.mtimeMs || this.cached.size !== stat.size) {
        this.cached = {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          parsed: parseBudgetAdmission(readFileSync(path, 'utf8'))
        }
      }
      parsed = this.cached.parsed
    } catch (error) {
      this.cached = null
      parsed = `unreadable (${(error as NodeJS.ErrnoException).code ?? String(error)})`
    }
    if (typeof parsed === 'string') {
      this.failOpen(path, parsed)
      return null
    }
    const age = this.deps.now() - parsed.at
    if (age > BUDGET_ADMISSION_STALE_MS) {
      this.failOpen(path, `stale: written ${Math.round(age / 1000)}s ago`)
      return null
    }
    return parsed
  }

  private failOpen(path: string, reason: string): void {
    const now = this.deps.now()
    if (now - this.lastFailOpenLog < FAIL_OPEN_LOG_MS) {
      return
    }
    this.lastFailOpenLog = now
    this.deps.log(`[budget-admission] ${path} ${reason}; admitting every turn`)
  }
}
