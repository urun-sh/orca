// New chats that run under ORCA_ACP_OVERFLOW_COMMAND (a sandbox shim) instead of waiting at the
// admission cap. Import-free so the idle sweep and the ACP launch can read it without a cycle.

/** A program that runs an omp chat elsewhere (a sandbox shim); unset keeps every chat local. */
export const ACP_OVERFLOW_COMMAND_ENV = 'ORCA_ACP_OVERFLOW_COMMAND'
/** Agents whose chats may overflow instead of waiting. */
export const ACP_OVERFLOW_AGENTS: ReadonlySet<string> = new Set(['omp'])
/** New chats that found the cap full and run under the overflow command; they hold no slot. */
export const acpOverflowSessions = new Set<string>()

export function acpOverflowCommand(env: NodeJS.ProcessEnv = process.env): string | null {
  return env[ACP_OVERFLOW_COMMAND_ENV]?.trim() || null
}

/** The overflow command a chat launches with, or null when it launches locally. */
export function acpOverflowLaunchCommand(sessionId: string, agent: string): string | null {
  const command = acpOverflowCommand()
  return command && ACP_OVERFLOW_AGENTS.has(agent) && acpOverflowSessions.has(sessionId)
    ? command
    : null
}

export function isAcpOverflowSession(sessionId: string): boolean {
  return acpOverflowSessions.has(sessionId)
}
