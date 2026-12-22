// A worker start whose worktree create never returns holds one of the long-poll slots every start
// needs, so a few of them refused every bot's worker start as `runtime_busy`.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { readRuntimeMetadata } from '../../../../server/runtime-metadata'
import { OrcaRuntimeRpcServer } from '../../../../server/runtime-rpc'
import {
  openFramedSession,
  sendRequest,
  waitFor
} from '../../../../server/runtime-rpc-test-harness'
import { createWorkerReleaseFixture, deferred } from '../release/worker-release.test-fixture'

const params = {
  spec: 'Place a worker',
  from: 'term_coord',
  agent: 'codex',
  worktree: 'new-top-level',
  repo: 'repo',
  setup: 'skip'
}

/** The release fixture's runtime, with a worktree create that returns only when the test says. */
function hungWorktreeCreate() {
  const fixture = createWorkerReleaseFixture()
  const { runtime, db } = fixture
  const creation = deferred<never>()
  vi.spyOn(runtime, 'showRepo').mockResolvedValue({ id: 'repo', path: '/repo' } as never)
  vi.spyOn(runtime, 'detectProjectLaunchContext').mockResolvedValue({ agents: ['codex'] } as never)
  vi.spyOn(runtime, 'listManagedWorktrees').mockResolvedValue({ worktrees: [] } as never)
  vi.spyOn(runtime, 'listRetiredWorktreeNames').mockResolvedValue({
    retiredNamesByRepo: {},
    retiredNameTiersByRepo: {}
  } as never)
  vi.spyOn(runtime, 'listTerminals').mockResolvedValue({ terminals: [] } as never)
  const createWorktree = vi
    .spyOn(runtime, 'createManagedWorktree')
    .mockImplementation(() => creation.promise)
  const dispatched = vi.spyOn(db, 'createStartingWorkerDispatch')
  const firstDispatchId = (): string => {
    const result = dispatched.mock.results[0]
    if (result?.type !== 'return') {
      throw new Error('no worker dispatch was created')
    }
    return result.value.dispatch.id
  }
  return { ...fixture, creation, createWorktree, firstDispatchId }
}

describe('a worker start whose worktree create never returns', () => {
  const cleanups: (() => Promise<void> | void)[] = []
  afterEach(async () => {
    vi.useRealTimers()
    for (const cleanup of cleanups.splice(0).toReversed()) {
      await cleanup()
    }
  })

  it('frees its long-poll slot when the dispatch is abandoned', async () => {
    const { runtime, db, creation, createWorktree, firstDispatchId } = hungWorktreeCreate()
    const userDataPath = mkdtempSync(join(tmpdir(), 'orca-placement-bound-'))
    const server = new OrcaRuntimeRpcServer({ runtime, userDataPath, longPollCap: 1 })
    await server.start()
    cleanups.push(async () => {
      creation.reject(new Error('test over'))
      await server.stop()
      rmSync(userDataPath, { recursive: true, force: true })
    })
    const metadata = readRuntimeMetadata(userDataPath)!
    const endpoint = metadata.transports[0]!.endpoint
    const request = (id: string, method: string, body: Record<string, unknown>) => ({
      id,
      authToken: metadata.authToken,
      method,
      params: body
    })

    const first = openFramedSession(endpoint, request('one', 'orchestration.workerStart', params))
    await waitFor(() => createWorktree.mock.calls.length === 1)
    expect(
      await sendRequest(endpoint, request('two', 'orchestration.workerStart', params))
    ).toMatchObject({ ok: false, error: { code: 'runtime_busy' } })

    expect(
      await sendRequest(
        endpoint,
        request('abandon', 'orchestration.workerAbandon', { dispatch: firstDispatchId() })
      )
    ).toMatchObject({ ok: true })
    await waitFor(() => first.frames.some((frame) => frame.id === 'one'))
    expect(first.frames.at(-1)).toMatchObject({ ok: false, error: { code: 'dispatch_inactive' } })
    expect(db.getWorkerDispatch(firstDispatchId())?.state).toBe('abandoned')

    openFramedSession(endpoint, request('three', 'orchestration.workerStart', params))
    await waitFor(() => createWorktree.mock.calls.length === 2)
  })

  it('fails within a bound, and starts no agent if the worktree turns up later', async () => {
    const { runtime, db, call, creation, createWorktree, firstDispatchId } = hungWorktreeCreate()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    let settled: unknown = 'still placing'
    void call('orchestration.workerStart', params).then(
      (receipt) => (settled = receipt),
      (error: unknown) => (settled = error)
    )

    await vi.advanceTimersByTimeAsync(10 * 60_000)

    expect(createWorktree).toHaveBeenCalledOnce()
    expect(settled).toMatchObject({ state: 'failed' })
    expect(db.getWorkerDispatch(firstDispatchId())).toMatchObject({
      state: 'failed',
      last_error: expect.stringContaining('did not finish within')
    })

    vi.useRealTimers()
    creation.resolve({
      worktree: { id: 'repo::late', repoId: 'repo', path: '/late', displayName: 'late' },
      startupTerminal: { handle: 'term_late' }
    } as never)
    await vi.waitFor(() => expect(runtime.closeTerminal).toHaveBeenCalledWith('term_late'))
    expect(runtime.sendTerminalAgentPrompt).not.toHaveBeenCalled()
    expect(db.getWorkerDispatch(firstDispatchId())?.state).toBe('failed')
  })
})
