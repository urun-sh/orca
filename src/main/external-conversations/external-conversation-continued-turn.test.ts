import { afterEach, expect, it } from 'vitest'
import {
  agentJournalItemKey,
  agentJournalSubmissionKey
} from '../../shared/agent-session/journal/agent-session-journal-item-key'
import type { AgentJournalMessageItem } from '../../shared/agent-session/journal/agent-session-journal-types'
import { agentSessionMessagePayload } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import type { ExternalConversationLink } from '../../shared/connectors/external-conversation-link'
import { setStructuredAgentSessionHost } from '../native-chat/agent-session-wire/host/structured-agent-session-registry'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD,
  hostTestMessage,
  hostTestOperationId
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  QUEUED_RIG_CALLER,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { continuationEnvelopeOf } from '../native-chat/agent-session-wire/recovery/structured-agent-session-restart-continuation-envelope'
import { usageLimitContinueMutation } from '../native-chat/agent-session-wire/recovery/structured-agent-session-usage-limit-continue-message'
import { ChatTurns } from './external-conversation-chat-turns'
import type { ConversationEvent } from './external-conversation-events'
import type { ExternalConversationSeam } from './external-conversation-seam'
import { installExternalConversations } from './external-conversations-install'

// Which turns answered deliveries lives in memory: after a restart or a usage limit only the journal
// can place the turn a continuation resumes, or its answer never reaches the conversation.
const zulip = { source: 'zulip' as const, externalId: '44:topic:2:lanternfish ad' }
const slack = { source: 'slack' as const, externalId: 'C1:111.222' }
const OWNED = { probeOwner: async () => ({ outcome: 'pid-absent' as const }) }
const answer = 'The ad is on this topic’s canvas.'

let rig: QueuedMessageTestRig | null = null
let seam: ExternalConversationSeam | null = null
afterEach(async () => {
  seam?.dispose('connectors_disabled')
  seam = null
  setStructuredAgentSessionHost(null)
  await rig?.dispose()
  rig = null
})

// A bot's chat linked to `conversation`, after one send: a delivery, or typed in Orca.
async function sent(conversation: typeof zulip | typeof slack, delivered = true) {
  rig = await createQueuedMessageTestRig(OWNED)
  setStructuredAgentSessionHost(rig.host)
  const link: ExternalConversationLink = {
    ...conversation,
    sessionId: SESSION,
    agent: 'codex',
    paneKey: 'pane',
    bot: { kind: 'bot', botId: 'growth' },
    createdAt: 0
  }
  // The seam is built at startup, before this launch's continuations.
  seam = installExternalConversations(
    {
      getRepos: () => [],
      getAllWorktreeMeta: () => ({ wt: { externalConversations: [link] } })
    } as never,
    {
      onWorktreeLifecycle: () => () => {},
      agentTransitions: { latestRow: () => null, subscribe: () => () => {} }
    } as never
  ).current()
  const body: AgentJournalMessageItem = {
    ...hostTestMessage('make the ad'),
    ...(delivered ? { origin: 'connector', connectorConversation: conversation } : {})
  }
  const sendId = hostTestOperationId()
  await rig.host.send(QUEUED_RIG_CALLER, {
    envelope: rig.envelope({ body: agentSessionMessagePayload(body) }, 'agentSession.send', sendId),
    body
  })
  await eventually(async () => expect((await rig!.submission(sendId))?.handedOverAt).toBeDefined())
  return { link, sendId }
}

async function runningTurn(sendId: string) {
  await rig!.settleAccepted(sendId, sendId)
  const identity = { provider: 'codex' as const, threadId: THREAD, turnId: `turn-${sendId}` }
  const events = rig!.providerEvents()
  events.appendItem(
    { ...identity, ordinal: 1 },
    { kind: 'turn', turnId: identity.turnId, state: 'running', userItemId: `orca:${sendId}` },
    { turnScope: { kind: 'thread' } }
  )
  events.publish()
  await events.written?.()
  return { turnId: identity.turnId, turnItemId: agentJournalItemKey({ ...identity, ordinal: 1 }) }
}

async function restart() {
  await rig!.restartHostProcess()
  setStructuredAgentSessionHost(rig!.host)
}

// Through the host's admission and back from the journal, as the resumed turn's opener is read.
async function journaled(mutation: Parameters<QueuedMessageTestRig['host']['send']>[1]) {
  expect(await rig!.host.send(QUEUED_RIG_CALLER, mutation)).toMatchObject({ ok: true })
  const reads = await rig!.host.journalReads(SESSION)
  const id = mutation.envelope.clientOperationId
  const item = await reads!.item(agentJournalSubmissionKey(id))
  return item!.body as AgentJournalMessageItem
}

const restartContinuation = async (cutId: string) =>
  journaled(
    await continuationEnvelopeOf(SESSION, 1, { work: { id: cutId } }, hostTestOperationId())
  )

// The resumed turn ends in a process that never saw the delivery.
async function resumedEnd(link: ExternalConversationLink, body: AgentJournalMessageItem) {
  const events: ConversationEvent[] = []
  const chats = new ChatTurns({
    setTimer: () => ({ cancel: () => {} }),
    now: () => NOW,
    workerActivities: async () => null,
    linkedFor: () => ({ link, workspace: { worktreeId: 'wt', sshHostId: null } }),
    emit: (event) => events.push(event),
    readHookRow: () => null,
    pendingPrompt: () => null,
    chatTurnOrigin: () => 'local',
    chatTurnDelivered: () => false,
    chatTurnDelivery: () => undefined,
    chatTurnWaiting: () => false,
    runningTurnReported: () => false,
    workLinks: async () => [],
    promptsAudience: () => true,
    turnOpener: () => null,
    keepAdoptedTurn: () => {}
  })
  chats.news({
    kind: 'turn-ended',
    sessionId: SESSION,
    outcome: 'success',
    at: NOW,
    readTurn: async () => ({
      lastAssistantMessage: answer,
      opener: { itemId: 'continuation', revision: 0, sequence: 9, observedAt: NOW, body },
      stamps: []
    })
  })
  await expect.poll(() => events.length).toBe(1)
  return events
}

const posted = [
  { kind: 'turn-ended', conversation: zulip, origin: 'delivery', lastAssistantMessage: answer }
]

it('posts the resumed turn of a delivery a restart cut', async () => {
  const { link, sendId } = await sent(zulip)
  const { turnId } = await runningTurn(sendId)
  await restart()
  expect(await resumedEnd(link, await restartContinuation(turnId))).toMatchObject(posted)
})

it('posts it when the restart cut the delivery before its turn opened', async () => {
  const { link, sendId } = await sent(zulip)
  await restart()
  expect(await resumedEnd(link, await restartContinuation(sendId))).toMatchObject(posted)
})

it('posts the continued turn of a delivery a usage limit cut', async () => {
  const { link, sendId } = await sent(zulip)
  const { turnItemId } = await runningTurn(sendId)
  // The limit's continue comes once the cut turn has ended: here by a relaunch.
  await restart()
  const { envelope, body } = await usageLimitContinueMutation({
    sessionId: SESSION,
    cut: { turnItemId, resetsAt: NOW },
    at: NOW,
    expectedRuntimeFence: 1
  })
  // Sent as a plain message: admission as the automatic continue needs a recorded usage-limit cut.
  const fields = { body: agentSessionMessagePayload(body) }
  const plain = rig!.envelope(fields, 'agentSession.send', envelope.clientOperationId)
  const kept = await journaled({ envelope: plain, body })
  expect(await resumedEnd(link, kept)).toMatchObject(posted)
})

it.each([
  ['a turn typed in Orca', zulip, false],
  ['a Slack delivery, which the reply outbox answers', slack, true]
] as const)('names no conversation for %s', async (_name, conversation, delivered) => {
  const { sendId } = await sent(conversation, delivered)
  const { turnId } = await runningTurn(sendId)
  await restart()
  expect(await restartContinuation(turnId)).not.toHaveProperty('connectorConversation')
})
