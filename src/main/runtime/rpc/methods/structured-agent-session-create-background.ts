import type {
  AgentSessionAttachResult,
  AgentSessionMutationResult
} from '../../../../shared/agent-session/agent-session-wire'
import { createStructuredAgentSessionForWorktree } from './structured-sessions/creation/structured-agent-session-create'
import { withNewChatAdmission } from './structured-sessions/creation/structured-agent-session-admission'

/** Background work: a chat with no tab, which opening it later (`agentSession.reveal`) adds.
 *  Queues at the new-chat admission cap unless its start never waits (a bot tagged LTX, or a bot
 *  automation run of an automation tagged LTX). */
export async function createBackgroundStructuredAgentSession(
  args: Omit<Parameters<typeof createStructuredAgentSessionForWorktree>[0], 'publishTab'> & {
    /** Set when the chat never waits at the admission cap; its caller knows the identity that tags it. */
    newChatAdmissionExempt?: true
  }
): Promise<AgentSessionMutationResult<AgentSessionAttachResult>> {
  const { newChatAdmissionExempt, ...createArgs } = args
  const created = await (newChatAdmissionExempt
    ? createStructuredAgentSessionForWorktree({ ...createArgs, publishTab: false })
    : withNewChatAdmission(
        { sessionId: createArgs.envelope.sessionId, agent: createArgs.agent },
        () => createStructuredAgentSessionForWorktree({ ...createArgs, publishTab: false })
      ))
  // Founding records every new chat as having a tab; this one has none for a restart to restore, yet
  // stays open, so orchestration mail still reaches it.
  if (created.ok) {
    await (
      await args.ensureHost()
    ).setSessionTabVisibility(args.envelope.sessionId, false, undefined, {
      background: true
    })
  }
  return created
}
