import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { KILO_LAUNCH_SPEC } from '../../kilo/kilo-acp-launch-spec'
import { OMP_ACP_DIALECT } from '../acp-dialects/omp-dialect'
// Recorded from omp 19.1.1 (`omp acp`, openrouter/openai/gpt-5-mini): an async bash call returns,
// its job traces before the reply, then OMP holds the prompt until the job ends.
import live from '../fixtures/omp-v19.1.1-background-job.json'
import { ACP_PROTOCOL_VERSION } from '../generated/acp-protocol.generated'
import { FakeAcpChild } from '../process/testing/acp-scripted-connection.test-fixture'
import { tick } from '../process/testing/acp-scripted-agent.test-support'
import { acquireAcpStructuredSession } from '../session/acp-structured-acquire'
import { AcpStructuredChildren } from '../session/children/acp-structured-child-lifecycle'

// OMP answers its prompt only once background jobs finish; the timeline sees the reply stand last.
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
  const idle = () => lane.translator.ownership.repliedWithJobsRunning
  send('working')
  await tick()
  return { replay, idle }
}

it('sees the reply stand last while the job it backgrounded runs', async () => {
  const { replay, idle } = await openOmpChat()
  await replay(live.repliedWithJobRunning)
  expect(idle()).toBe(true)
  await replay([live.jobDone])
  expect(idle()).toBe(false)
})

it('keeps the turn while a call runs or the agent thinks again after its reply', async () => {
  const [call, , , ...reply] = live.repliedWithJobRunning
  const running = await openOmpChat()
  await running.replay([call, ...reply])
  expect(running.idle()).toBe(false)

  const resumed = await openOmpChat()
  await resumed.replay(live.repliedWithJobRunning)
  await resumed.replay([live.thought])
  expect(resumed.idle()).toBe(false)
})
