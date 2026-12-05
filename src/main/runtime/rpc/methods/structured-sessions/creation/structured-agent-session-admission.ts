import {
  refuse,
  type AgentSessionWireRefusal
} from '../../../../../../shared/agent-session/failures/agent-session-wire-refusals'
import { getStructuredAgentSessionHost } from '../../../../../native-chat/agent-session-wire/host/structured-agent-session-registry'

/** Total live chat sessions the host admits; the reaper's cap is 16. */
export const DEFAULT_NEW_CHAT_ADMISSION_CAP = 16
/** 0 disables the limit; unset keeps the default. */
export const NEW_CHAT_ADMISSION_CAP_ENV = 'ORCA_ACP_ADMISSION_CAP'

export type NewChatAdmission =
  | { admitted: true }
  | {
      admitted: false
      cap: number
      liveCount: number
      refusal: AgentSessionWireRefusal
    }

export function newChatAdmissionCap(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env[NEW_CHAT_ADMISSION_CAP_ENV]?.trim()
  if (!raw) {
    return DEFAULT_NEW_CHAT_ADMISSION_CAP
  }
  const cap = Number(raw)
  return Number.isSafeInteger(cap) && cap >= 0 ? cap : DEFAULT_NEW_CHAT_ADMISSION_CAP
}

/**
 * Refuse only a new chat admission. The count is live provider children plus in-flight starts,
 * the same population the idle-exit census reports, not chat records.
 */
export function admitNewChatStart(args: {
  cap: number
  liveCount: number
  log?: (line: string) => void
}): NewChatAdmission {
  const { cap, liveCount } = args
  if (cap === 0 || liveCount < cap) {
    return { admitted: true }
  }
  const message = `New chat refused: this host has ${liveCount} live agent sessions, at its new-chat admission cap of ${cap} (${NEW_CHAT_ADMISSION_CAP_ENV}). Existing chats, workers and automation runs keep running; close or let idle chats sleep, or raise the cap.`
  const log = args.log ?? console.warn
  log(`[agent-session] new chat refused: ${liveCount} live agent sessions, admission cap ${cap}`)
  return {
    admitted: false,
    cap,
    liveCount,
    refusal: {
      ...refuse('agent_session_admission_capacity', { reason: 'newChatAdmissionCap' }, message),
      createAttemptRefusedBeforeCommit: true
    }
  }
}

/** Null admits; a refusal is already safe to return before any create effect.
 *  A create that replays or retries an existing chat is never a new admission. */
export function newChatAdmissionRefusal(args?: {
  sessionId?: string
  log?: (line: string) => void
}): AgentSessionWireRefusal | null {
  const host = getStructuredAgentSessionHost()
  if (args?.sessionId && host?.deps.store.getConversation(args.sessionId)) {
    return null
  }
  const admission = admitNewChatStart({
    cap: newChatAdmissionCap(),
    liveCount: host?.chatSessionCount() ?? 0,
    log: args?.log
  })
  return admission.admitted ? null : admission.refusal
}
