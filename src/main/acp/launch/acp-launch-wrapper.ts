import { resolveStructuredWorkerIdentityForSession } from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-authority'
import {
  ACP_OVERFLOW_AGENTS,
  acpOverflowLaunchCommand
} from '../../runtime/rpc/methods/structured-sessions/creation/acp-overflow-sessions'
import { acpResumeOverflowCommand } from '../../runtime/rpc/methods/structured-sessions/creation/structured-agent-session-admission'

/** A program that runs an omp worker elsewhere (a sandbox shim); unset keeps every worker local. */
export const ACP_WORKER_COMMAND_ENV = 'ORCA_ACP_WORKER_COMMAND'

/** A program every omp launch runs through, outermost (the host's root-agent gate): it is given the
 *  wrapped argv after `--` and decides where the agent runs. Unset launches as wrapped. */
export const ACP_ROOT_COMMAND_ENV = 'ORCA_ACP_ROOT_COMMAND'

/** The worker command a session launches under, or null when it is no worker or the env is unset.
 *  Resolves the worker like the child's seal does, so a /clear successor stays a worker. */
function acpWorkerLaunchCommand(sessionId: string, agent: string): string | null {
  const command = process.env[ACP_WORKER_COMMAND_ENV]?.trim()
  return command &&
    ACP_OVERFLOW_AGENTS.has(agent) &&
    resolveStructuredWorkerIdentityForSession(sessionId, null)
    ? command
    : null
}

/** What a session's agent is spawned as: a worker, or a chat that overflowed the admission cap (a new
 *  one at admission, a `resume` at launch), runs under its command, given the agent's argv after
 *  `--`; any other runs the agent itself. */
export function acpWrappedLaunch(
  sessionId: string,
  agent: string,
  launch: { command: string; args: string[] },
  resume?: { pinned?: (sessionId: string) => boolean }
): { command: string; args: string[] } {
  const wrapper =
    acpWorkerLaunchCommand(sessionId, agent) ??
    acpOverflowLaunchCommand(sessionId, agent) ??
    (resume ? acpResumeOverflowCommand(sessionId, agent, resume.pinned) : null)
  const wrapped = wrapper
    ? { command: wrapper, args: ['--', launch.command, ...launch.args] }
    : { command: launch.command, args: launch.args }
  const root = ACP_OVERFLOW_AGENTS.has(agent) ? process.env[ACP_ROOT_COMMAND_ENV]?.trim() : undefined
  return root ? { command: root, args: ['--', wrapped.command, ...wrapped.args] } : wrapped
}
