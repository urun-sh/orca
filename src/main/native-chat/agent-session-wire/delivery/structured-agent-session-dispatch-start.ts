// A handover's provider call, bounded so a start that never comes cannot hold the queue.

import type { AgentJournalMessageItem } from '../../../../shared/agent-session/journal/agent-session-journal-types'
import { StructuredAgentSessionInputNotAdmitted } from './structured-agent-session-input-admission'
import type { AgentSessionHandoverContext } from '../host/structured-agent-session-host-types'
import {
  agentSessionFailureFact,
  providerDiagnosticOf
} from '../../../../shared/agent-session/failures/agent-session-failure'
import type { AgentSessionExecutionOptions } from '../../../../shared/agent-session/options/protocol/agent-session-execution-options'
import { isAbortSignalReason } from '../../../../shared/concurrency/abort-signal-reason'
import { isAgentSessionOptionRejectedError } from '../options/structured-agent-session-option-error'
import { agentSessionFailureWords } from '../../../../shared/agent-session/failures/agent-session-failure-words'
import type { AgentSessionDispatchOutcome } from '../providers/structured-agent-session-adapter'

/** A handover still unadmitted after this long is cancelled before start so queued cards drain. */
const HANDOVER_START_TIMEOUT_MS = 5 * 60_000

/** The provider never started the send's turn within the bound, so nothing reached the agent. */
export class HandoverStartExpired extends StructuredAgentSessionInputNotAdmitted {}

/** Adapter throws may be lost replies; never resend. Only explicit rejection proves non-delivery. */
export async function dispatchSafely(
  ctx: AgentSessionHandoverContext,
  clientMessageId: string,
  body: AgentJournalMessageItem,
  requestedAt: number,
  executionOptions: AgentSessionExecutionOptions | undefined,
  queued: boolean,
  isCurrent: () => boolean,
  prepare: (fence: number) => Promise<AgentJournalMessageItem>,
  signal?: AbortSignal
): Promise<AgentSessionDispatchOutcome> {
  const { admitFreshInput } = ctx
  let timer: ReturnType<typeof setTimeout> | undefined
  const { promise: startExpired, reject: expireStart } = Promise.withResolvers<never>()
  timer = setTimeout(
    () => expireStart(new HandoverStartExpired(cancelledDispatch(queued))),
    HANDOVER_START_TIMEOUT_MS
  )
  timer.unref?.()
  try {
    const outcome = await Promise.race([
      ctx.adapter.dispatch({
        sessionId: ctx.sessionId,
        clientMessageId,
        body,
        ...(executionOptions ? { executionOptions } : {}),
        ...(signal ? { signal } : {}),
        ...(admitFreshInput
          ? {
              admitFreshInput: (enqueue, _signal, kind) =>
                admitFreshInput(enqueue, signal, prepare, kind)
            }
          : {}),
        isCurrent,
        fence: ctx.fence,
        requestedAt,
        onInputPreparation: ctx.recordRanOptions?.prepareInput,
        onExecutionSnapshot: ctx.recordRanOptions?.checkpoint
      }),
      startExpired
    ])
    return outcome
  } catch (error) {
    if (error instanceof StructuredAgentSessionInputNotAdmitted) {
      throw error
    }
    // This signal affects preparation only; its original reason proves no provider write.
    if (isAbortSignalReason(signal, error)) {
      throw new StructuredAgentSessionInputNotAdmitted(cancelledDispatch(queued))
    }
    if (isAgentSessionOptionRejectedError(error)) {
      return {
        state: 'rejected',
        ...agentSessionFailureWords(
          error.rejection ??
            agentSessionFailureFact('providerRejected', { detail: providerDiagnosticOf(error) }),
          { ...ctx.failureTextContext, surface: 'rejection' }
        )
      }
    }
    return { state: 'unknown', reason: error instanceof Error ? error.message : String(error) }
  } finally {
    clearTimeout(timer)
  }
}

/** Non-delivery proof applies only to queued handoffs; direct sends still owe stopped-history handling. */
export function cancelledDispatch(
  neverReachedAgent: boolean
): Extract<AgentSessionDispatchOutcome, { state: 'rejected' }> {
  return {
    state: 'rejected',
    ...agentSessionFailureWords(
      agentSessionFailureFact('cancelled', neverReachedAgent ? { neverReachedAgent } : {}),
      { surface: 'rejection' }
    )
  }
}
