import { runWithGitReadMemo } from '../../../../../../../git/command-runner/git-read-memo'
import { withPhaseSpan } from '../../../../../../../observability/phase-span'
import type { TuiAgent } from '../../../../../../../../shared/agent-launch/catalog/tui-agent'
import { isTuiAgent } from '../../../../../../../../shared/agent-launch/catalog/tui-agent-config'
import type { AgentLaunchModeReceipt as WorkerStartModeReceipt } from '../../../../../../../../shared/agent-launch/contracts/agent-launch-intent'
import type { OrcaRuntimeService } from '../../../../../../orca-runtime'
import { OrchestrationError } from '../../../../../../orchestration/orchestration-error'
import {
  THIS_COMPUTER,
  workerAgentNotInstalledMessage
} from '../../../../../../orchestration/workers/launch/worker-agent-computer-words'
import { resolveWorkerStartModeOnHost } from '../../../structured-workers/orchestration-worker-start-mode'

export const WORKER_AGENT_UNAVAILABLE = 'worker_agent_unavailable'

/** A paired server's not-installed refusal, naming the server as this Orca calls it. */
export function nameRefusingComputer(error: unknown, computer: string): unknown {
  const data =
    error instanceof OrchestrationError &&
    error.code === WORKER_AGENT_UNAVAILABLE &&
    typeof error.data === 'object' &&
    error.data !== null
      ? error.data
      : null
  const agent = data && 'agent' in data ? data.agent : undefined
  return data && 'reason' in data && data.reason === 'not_installed' && isTuiAgent(agent)
    ? new OrchestrationError(
        WORKER_AGENT_UNAVAILABLE,
        workerAgentNotInstalledMessage(agent, computer),
        data
      )
    : error
}

type PreflightRuntime = Pick<
  OrcaRuntimeService,
  'getStructuredAgentSessionCreateSupport' | 'detectProjectLaunchContext'
>

/**
 * Settle the worker's mode, and that its agent can run, on the computer that runs it, before any
 * workspace exists. A new workspace is checked through the repo it will be created in, which runs
 * where the workspace will; the created workspace is checked again once it exists.
 */
export async function preflightWorkerAgentOnHost(args: {
  runtime: PreflightRuntime
  mode: WorkerStartModeReceipt
  agent: TuiAgent | undefined
  resolvedWorktree?: { id: string; repoId: string }
  creationTarget?: { repoSelector: string }
  /** `--terminal` hands the task to an agent already running there. */
  terminal?: string
}): Promise<WorkerStartModeReceipt> {
  const { runtime, agent, creationTarget } = args
  const place = args.resolvedWorktree ? { worktreeId: args.resolvedWorktree.id } : creationTarget
  const [mode, installed] = await runWithGitReadMemo(() =>
    Promise.allSettled([
      // The chat check adds "new enough" for chats; a too-old CLI falls back or refuses there.
      withPhaseSpan('worker_start.mode_support', () =>
        resolveWorkerStartModeOnHost(runtime, args.mode, place, agent)
      ),
      // Installed is checked for every mode: a chat check alone never proves the CLI is there.
      withPhaseSpan('worker_start.agent_installed', () =>
        refuseUninstalledWorkerAgent(runtime, {
          agent,
          repoSelector: creationTarget?.repoSelector ?? args.resolvedWorktree?.repoId,
          terminal: args.terminal
        })
      )
    ])
  )
  // A mode refusal still outranks a missing CLI, as when the two ran in sequence.
  if (mode.status === 'rejected') {
    throw mode.reason
  }
  if (installed.status === 'rejected') {
    throw installed.reason
  }
  return mode.value
}

/** Every worker start's installed-agent check, before any workspace, terminal or Dispatch exists. An
 *  unreadable host (an unserved SSH target, a folder without one repo) is left to the launch. */
export async function refuseUninstalledWorkerAgent(
  runtime: Pick<OrcaRuntimeService, 'detectProjectLaunchContext'>,
  target: { agent: TuiAgent | undefined; repoSelector: string | undefined; terminal?: string }
): Promise<void> {
  const { agent, repoSelector } = target
  if (!agent || target.terminal || !repoSelector) {
    return
  }
  const installed = await runtime
    .detectProjectLaunchContext(repoSelector, agent)
    .then((context): readonly string[] => context.agents)
    .catch(() => null)
  if (installed && !installed.includes(agent)) {
    throw new OrchestrationError(
      WORKER_AGENT_UNAVAILABLE,
      workerAgentNotInstalledMessage(agent, THIS_COMPUTER),
      { effectsApplied: false, agent, reason: 'not_installed' }
    )
  }
}
