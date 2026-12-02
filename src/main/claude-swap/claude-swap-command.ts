import { accessSync, constants, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { runProcess } from '@orca/process-host'

export type ClaudeSwapCommandResult = {
  code: number | null
  stdout: string
  stderr: string
}

export class ClaudeSwapCommandError extends Error {
  constructor(
    message: string,
    readonly kind: 'missing' | 'timeout' | 'failed' | 'invalid'
  ) {
    super(message)
    this.name = 'ClaudeSwapCommandError'
  }
}

function isExecutableFile(path: string): boolean {
  try {
    if (!statSync(path).isFile()) {
      return false
    }
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** cswap is a POSIX CLI here; Windows/WSL detection is deliberately out of this slice. */
export function locateClaudeSwap(
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
  platform: NodeJS.Platform = process.platform
): string | null {
  if (platform === 'win32') {
    return null
  }
  const pathEntries = (env.PATH ?? '').split(delimiter).filter(Boolean)
  const candidates = [
    ...pathEntries.map((entry) => join(entry, 'cswap')),
    join(home, '.local', 'bin', 'cswap'),
    join(home, '.local', 'share', 'uv', 'tools', 'claude-swap', 'bin', 'cswap'),
    join(home, '.local', 'share', 'pipx', 'venvs', 'claude-swap', 'bin', 'cswap')
  ]
  const seen = new Set<string>()
  for (const candidate of candidates) {
    if (seen.has(candidate)) {
      continue
    }
    seen.add(candidate)
    if (isExecutableFile(candidate)) {
      return candidate
    }
  }
  return null
}

export async function runClaudeSwapCommand(
  program: string,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    signal?: AbortSignal
  }
): Promise<ClaudeSwapCommandResult> {
  let result
  try {
    result = await runProcess({
      program,
      args,
      env: options.env,
      timeoutMs: options.timeoutMs,
      signal: options.signal,
      maxOutputBytes: 4 * 1024 * 1024
    })
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      throw new ClaudeSwapCommandError('claude-swap is not installed.', 'missing')
    }
    throw new ClaudeSwapCommandError(
      error instanceof Error ? error.message : 'claude-swap could not run.',
      'failed'
    )
  }
  if (result.timedOut) {
    throw new ClaudeSwapCommandError('claude-swap timed out.', 'timeout')
  }
  return { code: result.code, stdout: result.stdout, stderr: result.stderr }
}
