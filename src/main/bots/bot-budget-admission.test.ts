import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { MessageRow } from '../runtime/orchestration/db/orchestration-records'
import { BudgetAdmissionGate } from './bot-budget-admission'
import { automationRunBudgetTurn } from './bot-budget-automation-run'
import { budgetHoldsMail } from './bot-budget-mail'
import { createBotAutomationDispatcher } from '../automations/bot-automation-launch'

const T0 = Date.parse('2026-12-14T12:00:00Z')
const CEO = { id: 'bot-ceo' }

let dir: string
let now: number
let clock: number
let logs: string[]
let spans: Record<string, string | number>[]
let gate: BudgetAdmissionGate

type Lane = { admit: boolean; level?: string }

function writeDecision(
  decision: {
    floor?: string
    p0?: number[]
    guard?: string
    bots?: Record<string, Lane>
    at?: number
  } = {}
): void {
  const path = join(dir, 'budget-admission.json')
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      at: new Date(decision.at ?? now).toISOString(),
      floor: decision.floor ?? 'none',
      p0_items: decision.p0 ?? [4070, 4134],
      guard_pattern: decision.guard ?? '^guard-',
      bots: decision.bots ?? { [CEO.id]: { admit: false, level: 'paused' } }
    })
  )
  // Distinct mtimes, as two syncs a minute apart have.
  clock += 1000
  utimesSync(path, clock, clock)
}

function mailRow(from: string, payload?: object): MessageRow {
  return {
    id: `msg-${Math.random()}`,
    from_handle: from,
    payload: payload ? JSON.stringify(payload) : null
  } as MessageRow
}

const itemMail = (number: number, itemActor: 'owner' | 'bot') =>
  mailRow('orca:items', { botItems: [{ number }], itemActor })

const held = (row: MessageRow, report?: number, release = vi.fn()) => ({
  release,
  held: budgetHoldsMail(() => CEO, gate)('s1', row, release, report)
})

beforeEach(() => {
  vi.useFakeTimers()
  dir = mkdtempSync(join(tmpdir(), 'budget-admission-'))
  now = T0
  clock = T0 / 1000
  logs = []
  spans = []
  gate = new BudgetAdmissionGate({
    path: () => join(dir, 'budget-admission.json'),
    now: () => now,
    log: (line) => logs.push(line),
    span: (attributes) => spans.push(attributes)
  })
})

afterEach(() => {
  vi.useRealTimers()
  rmSync(dir, { recursive: true, force: true })
})

describe('budget admission', () => {
  it('admits a turn a person started while the bot is paused', () => {
    writeDecision()
    expect(gate.verdict({ botId: CEO.id, human: true })).toMatchObject({ admit: true })
    // An owner's item comment is a person's turn; the same item changed by a bot is not.
    expect(held(itemMail(2, 'owner')).held).toBe(false)
    expect(held(itemMail(2, 'bot')).held).toBe(true)
  })

  it('holds bot mail unread, then releases it when the lane admits the bot', async () => {
    writeDecision()
    const first = held(mailRow('term_worker'))
    const second = held(mailRow('term_other'))
    expect(first.held && second.held).toBe(true)
    expect(logs.filter((line) => line.includes('holding'))).toHaveLength(2)

    now += 30_000
    await vi.advanceTimersByTimeAsync(30_000)
    expect(first.release).not.toHaveBeenCalled()

    writeDecision({ bots: { [CEO.id]: { admit: true, level: 'full' } } })
    await vi.advanceTimersByTimeAsync(5_000)
    expect(first.release).toHaveBeenCalledTimes(1)
    expect(second.release).toHaveBeenCalledTimes(1)
    expect(spans).toEqual([
      expect.objectContaining({
        'budget.bot_id': CEO.id,
        'budget.reason': 'budget paused',
        'budget.held_ms': 30_000
      }),
      expect.objectContaining({ 'budget.bot_id': CEO.id })
    ])
  })

  it('re-asks a hold every minute even when the file did not change', async () => {
    writeDecision({ bots: { [CEO.id]: { admit: false } } })
    const mail = held(mailRow('term_worker'))
    // Same bytes, same mtime: only the age of the decision moves, past ten minutes.
    now += 11 * 60_000
    await vi.advanceTimersByTimeAsync(60_000)
    expect(mail.release).toHaveBeenCalledTimes(1)
  })

  it('admits mail tied to a P0 item while the bot is paused, only on Orca’s own item sender', () => {
    writeDecision()
    expect(held(itemMail(4070, 'bot')).held).toBe(false)
    expect(held(itemMail(99, 'bot')).held).toBe(true)
    expect(held(mailRow('term_worker'), 4134).held).toBe(false)
    // A caller's payload may claim any item; it is not believed.
    expect(held(mailRow('term_worker', { botItems: [{ number: 4070 }] })).held).toBe(true)
  })

  it('human_only holds P0 mail but still admits a guard automation', () => {
    writeDecision({ floor: 'human_only', bots: { [CEO.id]: { admit: true } } })
    expect(held(itemMail(4070, 'bot')).held).toBe(true)
    const run = { trigger: 'scheduled' as const }
    expect(
      gate.verdict(automationRunBudgetTurn(CEO.id, { name: 'guard-prod-outage' }, run))
    ).toMatchObject({
      admit: true
    })
    expect(
      gate.verdict(automationRunBudgetTurn(CEO.id, { name: 'nightly digest' }, run))
    ).toMatchObject({
      admit: false
    })
    expect(
      gate.verdict(
        automationRunBudgetTurn(CEO.id, { name: 'nightly digest' }, { trigger: 'manual' })
      )
    ).toMatchObject({ admit: true })
  })

  it('admits everything, logging once per ten minutes, when the file is stale, missing or malformed', () => {
    writeDecision({ at: T0 - 11 * 60_000 })
    expect(held(mailRow('term_worker')).held).toBe(false)
    expect(held(mailRow('term_worker')).held).toBe(false)
    expect(logs.filter((line) => line.includes('stale'))).toHaveLength(1)

    writeFileSync(join(dir, 'budget-admission.json'), '{"version":2}')
    now += 11 * 60_000
    expect(held(mailRow('term_worker')).held).toBe(false)
    expect(logs.filter((line) => line.includes('malformed: version'))).toHaveLength(1)

    rmSync(join(dir, 'budget-admission.json'))
    expect(held(mailRow('term_worker')).held).toBe(false)
  })

  it('never reaches a running turn: only a turn about to begin waits', async () => {
    writeDecision({ bots: { [CEO.id]: { admit: true } } })
    const started: string[] = []
    const watch = (name: string) => ({
      dispose: vi.fn(),
      next: () => {
        started.push(name)
        return new Promise<never>(() => {})
      }
    })
    let current = watch('first')
    const dispatch = createBotAutomationDispatcher(
      {
        sendToChat: vi.fn(async () => ({
          sessionId: 'chat',
          clientMessageId: 'm',
          fingerprint: 'f'
        })),
        inLiveCall: vi.fn(async () => false)
      } as never,
      { watch: async () => current, deliver: vi.fn(), couldNotStart: vi.fn() } as never,
      undefined,
      gate
    )
    const launch = (name: string) =>
      dispatch({
        automation: { name, prompt: 'go' },
        run: { id: name, trigger: 'scheduled', createdAt: 1, title: name },
        target: { bot: { ...CEO, members: [] }, workspaceId: 'w', runsIn: 'chat' }
      } as never)

    const running = await launch('first')
    expect(running.chatSessionId).toBe('chat')
    expect(started).toEqual(['first'])

    writeDecision({ bots: { [CEO.id]: { admit: false } } })
    await vi.advanceTimersByTimeAsync(10_000)
    current = watch('second')
    let secondLaunched = false
    const second = launch('second').then((result) => {
      secondLaunched = true
      return result
    })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(secondLaunched).toBe(false)
    // The first run's turn was never disposed, stopped or re-asked.
    expect(started).toEqual(['first'])

    writeDecision({ bots: { [CEO.id]: { admit: true } } })
    await vi.advanceTimersByTimeAsync(5_000)
    await second
    expect(started).toEqual(['first', 'second'])
  })
})
