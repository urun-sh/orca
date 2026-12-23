import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KILO_LAUNCH_SPEC } from '../../kilo/kilo-acp-launch-spec'
import type { AcpLaunchSpec } from './acp-launch-contract'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { acquireAcpStructuredSession } from '../session/acp-structured-acquire'
import {
  mintStructuredWorkerHandle,
  mintStructuredWorkerPaneKey,
  structuredWorkerIdentities
} from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-identity'
import { structuredWorkerProcessIncarnation } from '../../runtime/orchestration/terminal-authority/structured-sessions/structured-worker-incarnation'

const OMP: AcpLaunchSpec = { ...KILO_LAUNCH_SPEC, agent: 'omp' }
const WORKER = 'worker-session'
const CHAT = 'chat-session'
const folders: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  structuredWorkerIdentities.clear()
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

/** The command and argv an omp session's agent process is spawned with. */
async function spawned(sessionId: string): Promise<{ command: string; args: string[] }> {
  const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-worker-launch-'))
  folders.push(dataDirectory)
  let child: FakeAcpChild | undefined
  const deps = {
    spec: OMP,
    resolveLaunch: async () => ({
      spec: OMP,
      command: 'omp',
      prefixArgs: [],
      args: ['acp'],
      cwd: dataDirectory,
      env: {},
      envToDelete: [],
      fullAccess: false,
      resume: null
    }),
    dataDirectory,
    connect: (spawn: never, options: never) => (child = new FakeAcpChild(spawn, options)),
    readProcessStartTime: async () => 1
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a scripted acquire reads only these fields
  await acquireAcpStructuredSession({
    acquire: {
      identity: { sessionId },
      fence: 1,
      spawnToken: 'token',
      events: { tryAppendTransition: () => ({ accepted: true }) }
    },
    deps,
    generation: 'g1',
    abandoned: () => false,
    track: () => {},
    onExit: () => {},
    onConnectionLost: () => {},
    onSettled: () => {},
    forceClose: () => {},
    interrupt: () => {}
  } as never)
  return { command: child!.launch.command, args: [...child!.launch.args] }
}

function registerWorker(sessionId: string): void {
  structuredWorkerIdentities.register({
    handle: mintStructuredWorkerHandle(),
    sessionId,
    agent: 'omp',
    paneKey: mintStructuredWorkerPaneKey(sessionId),
    processIncarnation: structuredWorkerProcessIncarnation(sessionId),
    worktreeId: 'repo::/worktree',
    hostScope: { kind: 'local', hostId: 'local' }
  })
}

describe('an omp worker launch', () => {
  it('runs under ORCA_ACP_WORKER_COMMAND, given omp acp as its argv, when it is set', async () => {
    vi.stubEnv('ORCA_ACP_WORKER_COMMAND', '/opt/urun/acp-sandbox')
    registerWorker(WORKER)
    expect(await spawned(WORKER)).toEqual({
      command: '/opt/urun/acp-sandbox',
      args: ['--', 'omp', 'acp']
    })
  })

  it('runs omp acp itself when it is unset', async () => {
    vi.stubEnv('ORCA_ACP_WORKER_COMMAND', '')
    registerWorker(WORKER)
    expect(await spawned(WORKER)).toEqual({ command: 'omp', args: ['acp'] })
  })

  it('leaves a chat that is not a worker on omp acp when it is set', async () => {
    vi.stubEnv('ORCA_ACP_WORKER_COMMAND', '/opt/urun/acp-sandbox')
    expect(await spawned(CHAT)).toEqual({ command: 'omp', args: ['acp'] })
  })
})

describe('ORCA_ACP_ROOT_COMMAND', () => {
  it('runs every omp launch through it, outside the worker command', async () => {
    vi.stubEnv('ORCA_ACP_ROOT_COMMAND', '/opt/urun/acp-root-gate')
    vi.stubEnv('ORCA_ACP_WORKER_COMMAND', '/opt/urun/acp-sandbox')
    registerWorker(WORKER)
    expect(await spawned(CHAT)).toEqual({
      command: '/opt/urun/acp-root-gate',
      args: ['--', 'omp', 'acp']
    })
    expect(await spawned(WORKER)).toEqual({
      command: '/opt/urun/acp-root-gate',
      args: ['--', '/opt/urun/acp-sandbox', '--', 'omp', 'acp']
    })
  })
})
