import { randomUUID } from 'node:crypto'
import { afterEach, describe, expect, it } from 'vitest'
import { createStructuredAgentSessionOperationId } from '../../shared/agent-session/lifecycle/operations/structured-agent-session-mutation'
import { structuredAgentSessionMessageSendMutation } from '../../shared/agent-session/requests/structured-agent-session-send-mutation'
import {
  HOST_TEST_NOW as NOW,
  HOST_TEST_SESSION as SESSION,
  hostTestMessage
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from '../native-chat/agent-session-wire/host/testing/structured-agent-session-queued-message-rig-provider.test-fixture'
import { callerFor } from './external-conversation-chat'
import type { LinkedConversation } from './external-conversation-links'
import {
  hostRedeliveryDeps,
  redeliverRestartKept
} from './external-conversation-restart-redelivery'

// A Zulip DM queued behind a running turn, then Orca restarted: the restart pause holds it until
// the asker writes again, so they never got an answer.
let rig: QueuedMessageTestRig

afterEach(() => rig.dispose())

const dm: LinkedConversation = {
  link: {
    source: 'zulip',
    externalId: '36:dm:35',
    sessionId: SESSION,
    agent: 'claude',
    paneKey: `structured:${SESSION}`,
    bot: { kind: 'bot', botId: 'ceo' },
    createdAt: NOW
  },
  workspace: { worktreeId: 'wt', sshHostId: null }
}

async function queuedDelivery(text: string, at: number): Promise<string> {
  const result = await rig.host.send(callerFor(dm.link), {
    ...structuredAgentSessionMessageSendMutation({
      sessionId: SESSION,
      clientOperationId: createStructuredAgentSessionOperationId(randomUUID, at),
      expectedRuntimeFence: 1,
      body: {
        ...hostTestMessage(text),
        origin: 'connector',
        connectorConversation: { source: 'zulip', externalId: '36:dm:35' }
      },
      delivery: 'queue-if-active'
    }),
    personsMessage: true
  })
  if (!result.ok || !('queued' in result.value)) {
    throw new Error(`expected a queued card, got ${JSON.stringify(result)}`)
  }
  return result.value.queued.messageId
}

async function keptByRestart(at: number): Promise<string> {
  rig = await createQueuedMessageTestRig({ restartable: true })
  await rig.workingSend()
  const card = await queuedDelivery('4469 DM proof', at)
  await rig.restartHostProcess()
  return card
}

const deps = () => hostRedeliveryDeps(rig.host, () => [dm], NOW, new AbortController().signal)

describe('connector messages a restart kept queued', () => {
  it('sends a recent one without waiting for its asker to write again', async () => {
    const card = await keptByRestart(NOW - 60_000)
    expect(await redeliverRestartKept(deps())).toEqual([card])
    await eventually(async () =>
      expect(await rig.handoff(card)).toMatchObject({ queuedMessageId: card })
    )
  })

  it('leaves one older than the window to its asker', async () => {
    const card = await keptByRestart(NOW - 2 * 60 * 60 * 1000)
    expect(await redeliverRestartKept(deps())).toEqual([])
    const { journal } = rig.host.collaboratorsForTests().sessions.get(SESSION)!
    const held = (await journal.queuedMessages.pauses()).find((p) => p.reason === 'restarted')
    expect({ held: held?.messageIds, drafts: await rig.drafts() }).toEqual({
      held: [card],
      drafts: [{ messageId: card, state: 'waiting' }]
    })
  })
})
