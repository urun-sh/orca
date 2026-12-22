import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { KILO_LAUNCH_SPEC } from '../../kilo/kilo-acp-launch-spec'
import { DISPATCH_REJECTED_CANCELLED } from '../../../shared/agent-session/requests/structured-agent-session-dispatch-rejection'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { tick } from '../process/testing/acp-scripted-agent.test-support'
import { acquireAcpStructuredSession } from '../session/acp-structured-acquire'
import { AcpStructuredChildren } from '../session/children/acp-structured-child-lifecycle'
import { ACP_STEER_CANCEL_TIMEOUT_MS } from './acp-steer-cancel'

// A steer waits behind the running prompt until the agent answers its cancel. An agent that never
// answers must not hold the chat's queued messages forever: past the bound the steer is refused as
// never sent, so its card waits again, and the hung child is retired so the next send starts fresh.
const folders: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function openChat() {
  const spec = KILO_LAUNCH_SPEC
  const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-steer-timeout-'))
  folders.push(dataDirectory)
  const settled: unknown[] = []
  const deps = {
    spec,
    resolveLaunch: async () => ({
      spec,
      command: 'agent',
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
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: the scripted chat reads only these deps
  const children = new AcpStructuredChildren(deps as never)
  let child: FakeAcpChild | undefined
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a scripted acquire reads only these fields
  const { session } = await acquireAcpStructuredSession({
    acquire: {
      identity: { sessionId: 'chat-1' },
      fence: 1,
      spawnToken: 'token',
      events: { tryAppendTransition: () => ({ accepted: true }) }
    },
    deps,
    generation: 'g1',
    abandoned: () => false,
    track: () => {},
    onExit: () => {},
    onConnectionLost: (lost: never, error: Error) => children.connectionLost(lost, error),
    onSettled: (settlement: unknown) => settled.push(settlement),
    forceClose: (id: string, reason: string) => children.stopAfterFailure(id, reason),
    interrupt: (id: string, reason: string) => children.interrupt(id, reason)
  } as never)
  children.sessions.set('chat-1', session)
  const agent = child!.agent
  agent.on('initialize', (frame) =>
    agent.reply(frame, { protocolVersion: ACP_PROTOCOL_VERSION, agentCapabilities: {} })
  )
  agent.on('session/new', (frame) => agent.reply(frame, { sessionId: 'agent-1' }))
  agent.confirmConfigOptions([])
  await session.open(new AbortController().signal)
  return { session, agent, settled }
}

it('refuses a steer the hung prompt never let through and retires the child', async () => {
  const { session, agent, settled } = await openChat()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  // The agent takes the prompt and then answers neither it nor the steer's cancel.
  agent.on('session/prompt', () => {})
  const send = (clientMessageId: string) =>
    session.turns!.dispatch({
      clientMessageId,
      prompt: [{ type: 'text', text: clientMessageId }],
      requestedAt: 1
    })
  send('working')
  send('steer')
  await tick()
  expect(agent.frames.filter((frame) => frame.method === 'session/cancel')).toHaveLength(1)

  await vi.advanceTimersByTimeAsync(ACP_STEER_CANCEL_TIMEOUT_MS - 1)
  expect(settled).not.toContainEqual(expect.objectContaining({ clientMessageId: 'steer' }))
  expect(session.journalClosed).toBeNull()

  await vi.advanceTimersByTimeAsync(1)
  await tick()
  expect(settled).toContainEqual({
    clientMessageId: 'steer',
    state: 'rejected',
    reason: DISPATCH_REJECTED_CANCELLED,
    rejection: expect.objectContaining({ kind: 'cancelled', neverReachedAgent: true })
  })
  expect(agent.frames.filter((frame) => frame.method === 'session/prompt')).toHaveLength(1)
  expect(session.journalClosed).not.toBeNull()
})
