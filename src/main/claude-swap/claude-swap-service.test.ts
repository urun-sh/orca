import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { ClaudeSwapService, type ClaudeSwapSettings } from './claude-swap-service'

const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function service(
  script: string | null,
  options: {
    listTimeoutMs?: number
    switchTimeoutMs?: number
    settings?: ClaudeSwapSettings
  } = {}
): { service: ClaudeSwapService; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'orca-claude-swap-'))
  dirs.push(dir)
  if (script !== null) {
    const program = join(dir, 'cswap')
    writeFileSync(program, script)
    chmodSync(program, 0o755)
  }
  const settings: ClaudeSwapSettings = {
    claudeSwapAccountsEnabled: true,
    activeClaudeManagedAccountId: null,
    activeClaudeManagedAccountIdsByRuntime: { host: null, wsl: {} },
    ...options.settings
  }
  return {
    service: new ClaudeSwapService(
      { getSettings: () => settings },
      {
        env: {
          PATH: script === null ? '' : `${dir}:${process.env.PATH ?? ''}`,
          HOME: dir
        },
        home: dir,
        platform: 'linux',
        ...(options.listTimeoutMs ? { listTimeoutMs: options.listTimeoutMs } : {}),
        ...(options.switchTimeoutMs ? { switchTimeoutMs: options.switchTimeoutMs } : {})
      }
    ),
    dir
  }
}

const LIST_JSON = JSON.stringify({
  schemaVersion: 1,
  activeAccountNumber: 1,
  accounts: [
    {
      number: 1,
      email: 'one@example.com',
      organizationName: 'Acme',
      active: true,
      usageStatus: 'ok',
      usage: { fiveHour: { pct: 20, resetsAt: '2026-06-22T23:29:59Z' } }
    },
    { number: 2, email: 'two@example.com', active: false, usageStatus: 'unavailable' }
  ]
})

describe.skipIf(process.platform === 'win32')('ClaudeSwapService', () => {
  it('reads list --json and caches it across roster reads', async () => {
    const { service: swap } = service(
      [
        '#!/bin/sh',
        'if [ "$1" = "list" ]; then',
        `  cat <<'EOF'`,
        LIST_JSON,
        'EOF',
        '  exit 0',
        'fi',
        'exit 2'
      ].join('\n')
    )
    await swap.refresh()
    expect(swap.state().status).toBe('ready')
    expect(swap.accounts().map((account) => account.id)).toEqual(['cswap:1', 'cswap:2'])
    expect(swap.accounts()[0]!.usage?.fiveHour?.pct).toBe(20)

    // A cached list avoids a second spawn until its freshness window lapses.
    await swap.refresh()
    expect(swap.accounts()).toHaveLength(2)
  })

  it('ignores stderr notices on a successful list', async () => {
    const { service: swap } = service(
      ['#!/bin/sh', 'echo "notice: usage cached" >&2', `cat <<'EOF'`, LIST_JSON, 'EOF'].join('\n')
    )
    await swap.refresh()
    expect(swap.accounts()).toHaveLength(2)
  })

  it('switches by slot number and honours switched:true', async () => {
    const { service: swap, dir } = service(
      [
        '#!/bin/sh',
        'dir=$(dirname "$0")',
        'echo "$@" > "$dir/args"',
        `cat <<'EOF'`,
        JSON.stringify({
          schemaVersion: 1,
          switched: true,
          from: { number: 1, email: 'one@example.com' },
          to: { number: 2, email: 'two@example.com' },
          reason: 'switched',
          message: 'Switched'
        }),
        'EOF'
      ].join('\n')
    )
    await expect(swap.switchTo('cswap:2')).resolves.toEqual({ from: 'one@example.com' })
    expect(readFileSync(join(dir, 'args'), 'utf8').trim()).toBe('switch 2 --json')
  })

  it('rejects switched:false and leaves the caller to keep the previous selection', async () => {
    const { service: swap } = service(
      [
        '#!/bin/sh',
        `cat <<'EOF'`,
        JSON.stringify({
          schemaVersion: 1,
          switched: false,
          from: { number: 1, email: 'one@example.com' },
          to: { number: 1, email: 'one@example.com' },
          reason: 'already-active',
          message: 'Already on Account-1'
        }),
        'EOF'
      ].join('\n')
    )
    await expect(swap.switchTo('cswap:1')).rejects.toThrow('Already on Account-1')
  })

  it('surfaces a handled error payload from a non-zero exit', async () => {
    const { service: swap } = service(
      [
        '#!/bin/sh',
        `cat <<'EOF'`,
        JSON.stringify({ schemaVersion: 1, error: { message: 'refresh token died' } }),
        'EOF',
        'exit 1'
      ].join('\n')
    )
    await expect(swap.switchTo('cswap:2')).rejects.toThrow('refresh token died')
  })

  it('times out list and keeps the roster unavailable', async () => {
    const { service: swap } = service('#!/bin/sh\nsleep 10\n', { listTimeoutMs: 100 })
    await expect(swap.refresh()).rejects.toThrow('timed out')
    expect(swap.state()).toEqual({
      status: 'unavailable',
      message: 'claude-swap timed out.'
    })
    expect(swap.accounts()).toEqual([])
  })

  it('degrades to no cswap accounts when the binary is absent', async () => {
    const { service: swap } = service(null, {
      settings: {
        activeClaudeManagedAccountId: 'saved',
        activeClaudeManagedAccountIdsByRuntime: { host: 'saved', wsl: {} }
      }
    })
    await expect(swap.refresh()).resolves.toBeUndefined()
    expect(swap.state().status).toBe('missing')
    expect(swap.accounts()).toEqual([])
    expect(swap.accountIds()).toBeNull()
    expect(swap.selectedUsageReading()).toBeNull()
  })
})
