import { afterEach, expect, it } from 'vitest'
import type { AgentMessageSource } from '../../../../../shared/agent-session/journal/agent-session-message-source'
import { AGENT_JOURNAL_THREAD_SCOPE } from '../../../../../shared/agent-session/journal/agent-session-journal-types'
import { OMP_ACP_DIALECT } from '../../../../acp/acp-dialects/omp-dialect'
import { AcpTimelineTranslator } from '../../../../acp/timeline/acp-timeline-translator'
import {
  OMP_BASH_STARTED,
  OMP_REPLY_END,
  OMP_REPLY_ENDED_WITH_JOB_RUNNING
} from '../../../../acp/acp-dialects/omp-background-wait-frames.test-fixture'
import { claudeAndCodexDeclared } from '../../providers/testing/structured-agent-session-adapter-router.test-fixture'
import {
  HOST_TEST_SESSION as SESSION,
  HOST_TEST_THREAD as THREAD
} from './structured-agent-session-host-test-data.test-fixture'
import {
  createQueuedMessageTestRig,
  type QueuedMessageTestRig
} from './structured-agent-session-queued-message-rig.test-fixture'
import { eventually } from './structured-agent-session-queued-message-rig-provider.test-fixture'

// OMP holds its ACP prompt open after its reply while background jobs run; mail must not wait on that.
let rig: QueuedMessageTestRig

afterEach(() => rig.dispose())

const MAIL: AgentMessageSource = {
  kind: 'agent',
  senders: [],
  orchestration: { message: 'mail-notice', mailbox: 'coordinator', dispatchId: null, messages: [] }
}

/** An OMP lane whose open prompt received `frames`. */
function ompLane(frames: unknown[]): AcpTimelineTranslator {
  const lane = new AcpTimelineTranslator({ sessionId: 'omp', dialect: OMP_ACP_DIALECT })
  lane.openPrompt('prompt-1', 1)
  frames.forEach((update, index) =>
    lane.notification('session/update', { sessionId: 'omp', update }, 2 + index)
  )
  return lane
}

/** An ACP agent (steering by cancel) mid-turn, with other agents' mail queued behind it. */
async function mailDuringTurn(lane: AcpTimelineTranslator): Promise<void> {
  const agents = claudeAndCodexDeclared()
  const declared = agents.capabilities.bind(agents)
  agents.capabilities = (agent) => {
    const capabilities = declared(agent)
    return capabilities && { ...capabilities, steering: 'queue' }
  }
  rig = await createQueuedMessageTestRig({
    hostDeps: { agents },
    mailJoinsOpenTurn: () => lane.ownership.awaitsOnlyBackgroundWork
  })
  await rig.settleAccepted(await rig.workingSend(), 'first')
  rig
    .providerEvents()
    .appendItem(
      { provider: 'codex', threadId: THREAD, turnId: 'turn-first', ordinal: 99 },
      { kind: 'turn', turnId: 'turn-first', state: 'running' },
      { turnScope: AGENT_JOURNAL_THREAD_SCOPE }
    )
  await rig.host.flushStreamedEvents(SESSION)
  await rig.send('status mail', 'queue-if-active', { internal: true, from: MAIL }).result
  await rig.host.collaboratorsForTests().conversationDelivery.loop.wake(SESSION)
}

it('steers mail into a turn held open only by a background job after the reply ended', async () => {
  await mailDuringTurn(ompLane(OMP_REPLY_ENDED_WITH_JOB_RUNNING))
  await eventually(() => expect(rig.dispatch).toHaveBeenCalledTimes(2))
  expect(rig.dispatch.mock.lastCall?.[0].body.blocks).toEqual([
    { type: 'text', text: 'status mail' }
  ])
  expect(await rig.drafts()).toEqual([])
})

it('holds mail while a tool call is still running in the turn', async () => {
  await mailDuringTurn(ompLane([OMP_BASH_STARTED, OMP_REPLY_END]))
  expect(rig.dispatch).toHaveBeenCalledOnce()
  expect(await rig.drafts()).toHaveLength(1)
})
