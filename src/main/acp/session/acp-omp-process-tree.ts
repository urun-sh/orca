import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

/**
 * Whether a finished omp ACP child runs nothing: no process under the agent other than its own
 * idle eval kernel. OMP cannot say whether a finished parent has background work, so an eviction
 * that must not cut such work reads the process tree, as the surface's ACP reaper does.
 * `rootPid` is the provider process Orca spawned: the agent itself, or the supervisor whose one
 * child is the agent. Null when the tree cannot be read or the agent is not found in it.
 */
export function ompAcpProcessTreeIdle(rootPid: number, procRoot = '/proc'): boolean | null {
  const rootArgv = processArgv(procRoot, rootPid)
  if (!rootArgv) {
    return null
  }
  // The supervisor's argv names the agent's command too, so the deeper match is the agent.
  const agent =
    childPids(procRoot, rootPid)?.find((pid) => isOmpAcp(processArgv(procRoot, pid))) ??
    (isOmpAcp(rootArgv) ? rootPid : null)
  if (agent === null) {
    return null
  }
  const tools = childPids(procRoot, agent)
  return tools === null ? null : tools.every((pid) => isIdleEvalKernel(procRoot, pid))
}

function isOmpAcp(argv: readonly string[] | null): boolean {
  if (!argv) {
    return false
  }
  const acp = argv.indexOf('acp')
  return acp > 0 && basename(argv[acp - 1]).startsWith('omp')
}

/** omp's own eval kernel with nothing running under it; one running code has a child. */
function isIdleEvalKernel(procRoot: string, pid: number): boolean {
  const argv = processArgv(procRoot, pid)
  if (!argv) {
    return false
  }
  const python =
    argv.some((arg) => arg.includes('omp-python-runner-')) &&
    argv.some((arg) => arg.endsWith('.py') && basename(arg).startsWith('runner-'))
  const js = argv.includes('__omp_worker_js_eval_process')
  return (python || js) && childPids(procRoot, pid)?.length === 0
}

function processArgv(procRoot: string, pid: number): string[] | null {
  try {
    return readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8')
      .split('\0')
      .filter(Boolean)
  } catch {
    return null
  }
}

/** Children across every thread; null when the process is gone or a list is unreadable. */
function childPids(procRoot: string, pid: number): number[] | null {
  let tids: string[]
  try {
    tids = readdirSync(join(procRoot, String(pid), 'task'))
  } catch {
    return null
  }
  const out: number[] = []
  for (const tid of tids) {
    let words: string[]
    try {
      words = readFileSync(join(procRoot, String(pid), 'task', tid, 'children'), 'utf8')
        .split(/\s+/)
        .filter(Boolean)
    } catch {
      // A thread that exited after the listing has no children left; any other failure (a kernel
      // without the children file, say) cannot prove the agent idle.
      if (existsSync(join(procRoot, String(pid), 'task', tid))) {
        return null
      }
      continue
    }
    for (const word of words) {
      const child = Number(word)
      if (!Number.isSafeInteger(child)) {
        return null
      }
      out.push(child)
    }
  }
  return out
}
