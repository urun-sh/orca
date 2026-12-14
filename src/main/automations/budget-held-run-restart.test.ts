import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeTestStores, createStore, testState } from '../persistence/persistence-test-harness'
import type { Store } from '../persistence/loading-store/store'
import { BudgetAdmissionGate } from '../bots/bot-budget-admission'
import { AutomationService } from './automation-service'
import { createBotAutomationDispatcher } from './bot-automation-launch'

vi.mock('electron', () => ({
  app: { getPath: () => testState.dir },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (plaintext: string) => Buffer.from(`encrypted:${plaintext}`, 'utf-8'),
    decryptString: (ciphertext: Buffer) => ciphertext.toString('utf-8').slice('encrypted:'.length)
  }
}))

const MINUTE = 60_000
const BOT = {
  id: 'bot-ceo',
  name: 'CEO',
  paused: false,
  folderWorkspaceId: 'folder-1',
  members: []
}

let budgetDir: string
let decisionClock: number

function writeDecision(admit: boolean): void {
  const path = join(budgetDir, 'budget-admission.json')
  writeFileSync(
    path,
    JSON.stringify({
      version: 1,
      at: new Date().toISOString(),
      floor: 'none',
      p0_items: [],
      guard_pattern: '^guard-',
      bots: { [BOT.id]: { admit, level: admit ? 'ok' : 'paused', reason: 'test' } }
    })
  )
  decisionClock += 1
  utimesSync(path, decisionClock, decisionClock)
}

function openStore(): Store {
  const store = createStore()
  vi.spyOn(store, 'getBots').mockReturnValue([BOT as never])
  vi.spyOn(store, 'getFolderWorkspaces').mockReturnValue([
    { id: 'folder-1', folderPath: '/tmp/ceo-folder' } as never
  ])
  return store
}

describe('a budget-held automation run across a restart', () => {
  beforeEach(() => {
    testState.dir = mkdtempSync(join(tmpdir(), 'orca-budget-hold-restart-'))
    budgetDir = mkdtempSync(join(tmpdir(), 'orca-budget-decision-'))
    decisionClock = 1_000
    vi.useFakeTimers({
      toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval']
    })
    vi.setSystemTime(new Date('2026-11-09T08:58:30Z'))
  })

  afterEach(async () => {
    await closeTestStores()
    vi.useRealTimers()
    rmSync(testState.dir, { recursive: true, force: true })
    rmSync(budgetDir, { recursive: true, force: true })
  })

  function botService(store: Store, sendToChat: () => Promise<unknown>) {
    const gate = new BudgetAdmissionGate({
      path: () => join(budgetDir, 'budget-admission.json'),
      log: () => {},
      span: () => {}
    })
    const dispatcher = createBotAutomationDispatcher(
      { sendToChat, inLiveCall: async () => false } as never,
      {
        watch: async () => ({ dispose: vi.fn(), next: () => new Promise<never>(() => {}) }),
        deliver: vi.fn(),
        couldNotStart: vi.fn()
      } as never,
      undefined,
      gate
    )
    return new AutomationService(store, {
      botDispatcher: dispatcher,
      terminalObserver: {
        resolveRunTerminal: () => null,
        observeCompletion: () => new Promise<never>(() => {})
      }
    })
  }

  const sendReply = { sessionId: 'chat-1', clientMessageId: 'm-1', fingerprint: 'f-1' }

  /** A bot's scheduled run reaches its 09:00 slot while the lane refuses the bot's new turns. */
  async function heldRun() {
    writeDecision(false)
    const sendToChat = vi.fn(async () => sendReply)
    const store = openStore()
    store.addRepo({ id: 'r1', path: '/repo', displayName: 'test', badgeColor: '#fff', addedAt: 1 })
    const automation = store.createAutomation({
      name: 'Nightly digest',
      prompt: 'Digest',
      agentId: 'claude',
      projectId: 'r1',
      workspaceMode: 'existing',
      workspaceId: null,
      timezone: 'UTC',
      rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
      dtstart: Date.parse('2026-11-08T00:00:00Z'),
      missedRunGraceMinutes: 60,
      bot: { botId: BOT.id, runsIn: 'chat', resultsTo: 'chat' }
    } as never)
    const service = botService(store, sendToChat)
    service.start()
    await vi.advanceTimersByTimeAsync(2 * MINUTE)
    const [held] = store.listAutomationRuns(automation.id)
    expect(held).toMatchObject({
      status: 'dispatching',
      budgetHold: { reason: expect.any(String) }
    })
    expect(sendToChat).not.toHaveBeenCalled()
    return { store, service, automation, held, sendToChat }
  }

  async function admitAndSettle(): Promise<void> {
    writeDecision(true)
    await vi.advanceTimersByTimeAsync(10 * 1000)
    await vi.advanceTimersByTimeAsync(5 * MINUTE)
  }

  it('starts the held run once after a restart, when the lane admits it', async () => {
    const { store, service, automation, held, sendToChat } = await heldRun()
    // The old process is gone; its in-memory hold may still stir.
    service.stop()
    await store.freezeWritesAsync()
    const after = openStore()
    const restarted = botService(after, sendToChat)
    restarted.start()
    await vi.advanceTimersByTimeAsync(2 * MINUTE)

    expect(after.listAutomationRuns(automation.id)).toMatchObject([
      { id: held.id, status: 'dispatching', budgetHold: held.budgetHold }
    ])
    expect(sendToChat).not.toHaveBeenCalled()

    await admitAndSettle()

    expect(sendToChat).toHaveBeenCalledTimes(1)
    const runs = after.listAutomationRuns(automation.id)
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ id: held.id, status: 'dispatched' })
    expect(runs[0].budgetHold).toBeUndefined()
    restarted.stop()
  })

  it('does not start the run a second time when the same process stops and starts the scheduler', async () => {
    const { service, automation, store, sendToChat } = await heldRun()
    service.stop()
    service.start()
    await vi.advanceTimersByTimeAsync(MINUTE)

    await admitAndSettle()

    expect(sendToChat).toHaveBeenCalledTimes(1)
    expect(store.listAutomationRuns(automation.id)).toHaveLength(1)
    service.stop()
  })
})
