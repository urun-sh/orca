import { describe, expect, it } from 'vitest'
import type { Bot } from '../../shared/bot-types'
import type { AutomationRun } from '../../shared/automations/history/automation-run'
import { agentJournalSubmissionKey } from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type {
  AgentJournalRenderItem,
  AgentJournalSubmission
} from '../../shared/agent-session/journal/agent-session-journal-types'
import { normalizeLoadedAutomationRuns } from '../persistence/loading-store/profile-loading/normalize-loaded-state-collections'
import type { PersistedState } from '../../shared/orca-profiles/persisted-state-types'
import { watchBotTurnEnds } from './bot-run-turn-watch'
import {
  deliverBotRunResult,
  type BotRunDeliveryDependencies,
  type BotRunResult
} from './bot-run-results'

const NOTICE =
  "This run's message was answered together with another message, so its result wasn't posted."
const RESULT = 'Sandbox ready.'
const POSTED_RESULT = `Result of "sandbox-watch":\n\n${RESULT}`
const RUN_KEY = agentJournalSubmissionKey('run')

function journalItem(
  itemId: string,
  turnItemId: string,
  body: AgentJournalRenderItem['body']
): AgentJournalRenderItem {
  return {
    itemId,
    revision: 1,
    sequence: 1,
    observedAt: 1,
    turnScope: turnItemId === '' ? { kind: 'thread' } : { kind: 'turn', turnItemId },
    body
  }
}

function submission(
  clientMessageId: string,
  answeredInTurn?: AgentJournalSubmission['answeredInTurn']
): AgentJournalSubmission {
  return {
    clientMessageId,
    fence: 1,
    payloadFingerprint: `fp-${clientMessageId}`,
    dispatchState: 'accepted',
    providerItemId: `p-${clientMessageId}`,
    reason: null,
    submittedAt: 1,
    resolvedAt: 2,
    ...(answeredInTurn ? { answeredInTurn } : {})
  }
}

/** The run's turn, as its session journals it: the run opened the turn, and when `shared` the mail
 *  reply from another session was folded into it (`answeredInTurn`), which makes the turn shared. */
function batchedTurn(answered: boolean, shared: boolean) {
  const turnItemId = 'turn-1'
  const items = [
    journalItem(RUN_KEY, turnItemId, {
      kind: 'message',
      role: 'user',
      blocks: [{ type: 'text', text: 'check the sandbox' }]
    }),
    ...(answered
      ? [
          journalItem('answer-1', turnItemId, {
            kind: 'message',
            role: 'assistant',
            blocks: [{ type: 'text', text: RESULT }]
          })
        ]
      : []),
    journalItem(turnItemId, '', {
      kind: 'turn',
      turnId: 't1',
      state: 'completed',
      outcome: 'success',
      userItemId: RUN_KEY
    })
  ]
  const submissions = [
    submission('run'),
    ...(shared ? [submission('reply', { turnItemId, via: 'steer' })] : [])
  ]
  const host = {
    subscribeTurnCompletions: () => () => {},
    subscribe: async () => () => {},
    history: async () => ({ ok: false }),
    currentWork: async () => null,
    journalReads: async () => ({
      operationWindow: async () => ({ snapshot: { sessionId: 'chat', items, submissions } })
    })
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the fake implements every host read the watch makes; the send-turn read over its journal is the real one
  return watchBotTurnEnds(host as never).next({
    sessionId: 'chat',
    clientMessageId: 'run',
    fingerprint: 'fp-run'
  })
}

function recordingDeliver(ended: BotRunResult['ended']) {
  const posted: string[] = []
  const deps = {
    sendToChat: async (_bot: Bot, text: string) => {
      posted.push(text)
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the chat path the result takes calls only sendToChat
  return deliverBotRunResult(deps as never, {
    automation: { id: 'a1', name: 'sandbox-watch', dtstart: 0, bot: undefined },
    run: { id: 'r1', trigger: 'scheduled' },
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the chat path the result takes reads only the bot's identity
    bot: { id: 'b1', name: 'watcher' } as Bot,
    target: { runsIn: 'new', resultsTo: 'chat', letBotReact: true },
    sessionId: 's-run',
    ended
  }).then((completion) => ({ posted, completion }))
}

describe('a run answered together with another message', () => {
  it('completes: its prompt was handled in the turn that answered it', async () => {
    const completion = await deliverBotRunResult(
      {} as BotRunDeliveryDependencies,
      {
        ended: { unavailable: 'shared' }
      } as BotRunResult
    )
    expect(completion).toEqual({ status: 'completed', outputSnapshot: null, error: NOTICE })
  })

  it('reads as completed when an older build stored it as failed', () => {
    const run = {
      id: 'r1',
      automationId: 'a1',
      runNumber: 25,
      status: 'dispatch_failed',
      error: NOTICE,
      createdAt: 1,
      scheduledFor: 1
    } as AutomationRun
    const other = { ...run, id: 'r2', runNumber: 26, error: 'Could not start.' }
    let saved = false
    const runs = normalizeLoadedAutomationRuns(
      { automationRuns: [run, other] } as PersistedState,
      () => (saved = true)
    )
    expect(runs.map((r) => r.status)).toEqual(['completed', 'dispatch_failed'])
    expect(saved).toBe(true)
  })
})

describe('a run whose turn batched a mail reply from another session', () => {
  it('posts the run result the batched turn wrote, once', async () => {
    const { posted, completion } = await recordingDeliver(await batchedTurn(true, true))
    expect(completion.status).toBe('completed')
    expect(posted).toEqual([POSTED_RESULT])
  })

  it('matches the unbatched result byte for byte', async () => {
    const batched = await recordingDeliver(await batchedTurn(true, true))
    const unbatched = await recordingDeliver(await batchedTurn(true, false))
    expect(batched.posted).toEqual(unbatched.posted)
  })

  it('posts nothing extra when the batched turn wrote no result', async () => {
    const { posted, completion } = await recordingDeliver(await batchedTurn(false, true))
    expect(completion.status).toBe('completed')
    expect(posted).toEqual([])
  })
})
