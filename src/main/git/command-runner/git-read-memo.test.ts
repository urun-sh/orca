import { describe, expect, it } from 'vitest'
import { runGitWithReadMemo, runWithGitReadMemo } from './git-read-memo'

function countedGit() {
  const spawned: string[] = []
  const run = (args: string[], cwd = '/repo', fail?: Error) =>
    runGitWithReadMemo(args, { cwd }, async () => {
      spawned.push(`${cwd}:${args.join(' ')}`)
      await Promise.resolve()
      if (fail) {
        throw fail
      }
      return { stdout: `out:${args.join(' ')}`, stderr: '' }
    })
  return { spawned, run }
}

describe('runGitWithReadMemo', () => {
  it('spawns once per distinct read inside one create', async () => {
    const { spawned, run } = countedGit()
    await runWithGitReadMemo(async () => {
      await run(['config', '--list'])
      await run(['remote'])
      await run(['for-each-ref', '--format=%(refname)', 'refs/remotes'])
      await run(['config', '--list'])
      await run(['remote'])
      await run(['rev-parse', '--verify', 'origin/main'])
      await run(['rev-parse', '--verify', 'origin/main'])
      await run(['rev-parse', '--verify', 'origin/main'])
      await run(['for-each-ref', '--format=%(refname)', 'refs/remotes'])
    })
    expect(spawned).toHaveLength(4)
  })

  it('shares one spawn between concurrent identical reads', async () => {
    const { spawned, run } = countedGit()
    const results = await runWithGitReadMemo(() =>
      Promise.all([run(['remote']), run(['remote']), run(['remote'])])
    )
    expect(spawned).toHaveLength(1)
    expect(results.map((result) => result.stdout)).toEqual([
      'out:remote',
      'out:remote',
      'out:remote'
    ])
  })

  it('keeps repos apart', async () => {
    const { spawned, run } = countedGit()
    await runWithGitReadMemo(async () => {
      await run(['remote'], '/repo-a')
      await run(['remote'], '/repo-b')
    })
    expect(spawned).toHaveLength(2)
  })

  it('rereads after any write', async () => {
    const { spawned, run } = countedGit()
    await runWithGitReadMemo(async () => {
      await run(['rev-parse', '--verify', 'feature'])
      await run(['worktree', 'add', '-b', 'feature', '/wt', 'origin/main'])
      await run(['rev-parse', '--verify', 'feature'])
    })
    expect(spawned).toHaveLength(3)
  })

  it('never caches outside a create scope', async () => {
    const { spawned, run } = countedGit()
    await run(['remote'])
    await run(['remote'])
    expect(spawned).toHaveLength(2)
  })

  it('replays a Git exit failure but retries an aborted spawn', async () => {
    const exit = Object.assign(new Error('not a ref'), { code: 1 })
    const abort = Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })
    const { spawned, run } = countedGit()
    await runWithGitReadMemo(async () => {
      await expect(run(['rev-parse', '--verify', 'missing'], '/repo', exit)).rejects.toBe(exit)
      await expect(run(['rev-parse', '--verify', 'missing'])).rejects.toBe(exit)
      await expect(run(['rev-parse', '--verify', 'other'], '/repo', abort)).rejects.toBe(abort)
      await run(['rev-parse', '--verify', 'other'])
    })
    expect(spawned).toHaveLength(3)
  })
})
