import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { KILO_LAUNCH_SPEC } from '../../kilo/kilo-acp-launch-spec'
import { OMP_ACP_DIALECT } from '../acp-dialects/omp-dialect'
import {
  OMP_BASH_STARTED,
  OMP_REPLY_END,
  OMP_REPLY_ENDED_WITH_JOB_RUNNING
} from '../acp-dialects/omp-background-wait-frames.test-fixture'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { tick, type FakeFrame } from '../process/testing/acp-scripted-agent.test-support'
import { acquireAcpStructuredSession } from '../session/acp-structured-acquire'
import { AcpStructuredChildren } from '../session/children/acp-structured-child-lifecycle'

// OMP answers its prompt only once background jobs finish; a steer then cancels only that wait.
const folders: string[] = []
afterEach(async () => {
  await Promise.all(folders.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function openOmpChat() {
  const spec = { ...KILO_LAUNCH_SPEC, dialect: OMP_ACP_DIALECT }
  const dataDirectory = await mkdtemp(join(tmpdir(), 'orca-background-wait-'))
  folders.push(dataDirectory)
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
    onSettled: () => {},
    forceClose: (id: string, reason: string) => children.stopAfterFailure(id, reason),
    interrupt: (id: string, reason: string) => children.interrupt(id, reason)
  } as never)
  const agent = child!.agent
  agent.on('initialize', (frame) =>
    agent.reply(frame, { protocolVersion: ACP_PROTOCOL_VERSION, agentCapabilities: {} })
  )
  agent.on('session/new', (frame) => agent.reply(frame, { sessionId: 'agent-1' }))
  agent.confirmConfigOptions([])
  await session.open(new AbortController().signal)
  const prompts: FakeFrame[] = []
  agent.on('session/prompt', (frame) => prompts.push(frame))
  const turns = session.turns!
  const send = (text: string) =>
    turns.dispatch({ clientMessageId: text, prompt: [{ type: 'text', text }], requestedAt: 1 })
  const replay = async (frames: unknown[]) => {
    for (const update of frames) {
      agent.notify('session/update', { sessionId: 'agent-1', update })
    }
    await tick()
  }
  const lane = session.lane!
  const idle = () => lane.translator.ownership.awaitsOnlyBackgroundWork
  return { agent, prompts, send, replay, idle }
}

it('steers into a prompt held only for a background job by cancelling that wait', async () => {
  const { agent, prompts, send, replay, idle } = await openOmpChat()
  send('working')
  await tick()
  await replay(OMP_REPLY_ENDED_WITH_JOB_RUNNING)
  expect(idle()).toBe(true)

  send('status mail')
  await tick()
  expect(agent.frames.filter((frame) => frame.method === 'session/cancel')).toHaveLength(1)
  agent.reply(prompts[0], { stopReason: 'cancelled' })
  await tick()
  expect(prompts).toHaveLength(2)
  expect(prompts[1].params).toMatchObject({ prompt: [{ type: 'text', text: 'status mail' }] })
})

it('keeps the turn while a call runs or the agent writes again after its reply ended', async () => {
  const running = await openOmpChat()
  running.send('working')
  await tick()
  await running.replay([OMP_BASH_STARTED, OMP_REPLY_END])
  expect(running.idle()).toBe(false)

  const resumed = await openOmpChat()
  resumed.send('working')
  await tick()
  await resumed.replay(OMP_REPLY_ENDED_WITH_JOB_RUNNING)
  await resumed.replay([
    { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'bg_31 finished' } }
  ])
  expect(resumed.idle()).toBe(false)
})
