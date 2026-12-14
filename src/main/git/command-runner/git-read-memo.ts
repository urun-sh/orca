import { AsyncLocalStorage } from 'node:async_hooks'
import {
  findGitSubcommandIndex,
  isWslDirectGitReadCommand
} from '../../../shared/git/commands/git-command-classification'
import type { GitExecOptions } from './git-exec-options'

type GitTextResult = { stdout: string; stderr: string }
type MemoEntry = { startedAt: number; result: Promise<GitTextResult> }
type MemoScope = { entries: Map<string, MemoEntry> }

const MEMO_MAX_AGE_MS = 15_000
const MEMOIZED_SUBCOMMANDS = new Set([
  'config',
  'remote',
  'for-each-ref',
  'rev-parse',
  'show-ref',
  'branch',
  'rev-list'
])
// Any option beyond these changes how a child runs, so such calls always spawn.
const MEMOIZABLE_OPTION_KEYS = new Set([
  'cwd',
  'timeout',
  'maxBuffer',
  'admissionTier',
  'wslDistro',
  'hostGit',
  'preferWslDirectGit'
])

const scopes = new AsyncLocalStorage<MemoScope>()

/** Repeated identical Git reads inside one workspace create share a single spawn. */
export function runWithGitReadMemo<T>(run: () => Promise<T>): Promise<T> {
  if (scopes.getStore()) {
    return run()
  }
  return scopes.run({ entries: new Map() }, run)
}

function memoSubcommand(args: readonly string[]): string | null {
  if (!isWslDirectGitReadCommand(args)) {
    return null
  }
  const index = findGitSubcommandIndex(args)
  const subcommand = index === -1 ? undefined : args[index]
  return subcommand && MEMOIZED_SUBCOMMANDS.has(subcommand) ? subcommand : null
}

function memoKey(args: readonly string[], options: GitExecOptions): string | null {
  for (const [key, value] of Object.entries(options)) {
    if (value !== undefined && !MEMOIZABLE_OPTION_KEYS.has(key)) {
      return null
    }
  }
  if (options.encoding !== undefined && options.encoding !== 'utf8') {
    return null
  }
  return JSON.stringify([
    options.cwd,
    options.wslDistro ?? null,
    options.hostGit ?? null,
    options.preferWslDirectGit ?? null,
    args
  ])
}

function hasExitCode(error: unknown): boolean {
  return (
    typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number'
  )
}

export function runGitWithReadMemo(
  args: readonly string[],
  options: GitExecOptions,
  exec: () => Promise<GitTextResult>
): Promise<GitTextResult> {
  const scope = scopes.getStore()
  if (!scope) {
    return exec()
  }
  if (!isWslDirectGitReadCommand(args)) {
    // Whatever a write changes, a later read must see it.
    scope.entries.clear()
    return exec().finally(() => scope.entries.clear())
  }
  const key = memoSubcommand(args) ? memoKey(args, options) : null
  if (key === null) {
    return exec()
  }
  const now = Date.now()
  const hit = scope.entries.get(key)
  if (hit && now - hit.startedAt <= MEMO_MAX_AGE_MS) {
    return hit.result.then((result) => ({ ...result }))
  }
  const result = exec()
  scope.entries.set(key, { startedAt: now, result })
  // Aborts and timeouts say nothing about the repo, so only real Git exits stay cached.
  result.catch((error: unknown) => {
    if (!hasExitCode(error) && scope.entries.get(key)?.result === result) {
      scope.entries.delete(key)
    }
  })
  return result.then((value) => ({ ...value }))
}
