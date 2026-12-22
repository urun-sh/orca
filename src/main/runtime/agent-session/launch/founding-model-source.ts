export const ORCA_ACP_MODEL_SOURCE_ENV = 'ORCA_ACP_MODEL_SOURCE'

// In memory: a restart loses the mark, and the chat then reads as unset.
const pinnedModelBySession = new Map<string, string>()

/** Call before a chat's founding launch when its model was seeded from bot or automation configuration. */
export function markFoundingModelPinned(sessionId: string, model: string): void {
  pinnedModelBySession.set(sessionId, model)
}

/** `pin` only while `launchedModel` is the configured model; otherwise unset (read as pick). */
export function modelSourceEnvironment(
  sessionId: string,
  launchedModel: string | undefined
): Record<string, string> {
  return launchedModel !== undefined && pinnedModelBySession.get(sessionId) === launchedModel
    ? { [ORCA_ACP_MODEL_SOURCE_ENV]: 'pin' }
    : {}
}
