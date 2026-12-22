// `orca zulip post --file` and `orca bot reply --file` with a file too big for one RPC message: the
// CLI's calls run the host's real methods, under the transports' message limit, up to a fake Zulip.
import { randomBytes } from 'node:crypto'
import { mkdtemp, rm, truncate, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES } from '../../shared/remote-runtime/rpc/local-runtime-rpc-limits'
import { AgentSessionAttachmentStore } from '../../main/native-chat/agent-session-attachments/agent-session-attachment-store'
import { setAgentSessionAttachmentStore } from '../../main/native-chat/agent-session-attachments/agent-session-attachment-store-registry'
import { setStructuredAgentSessionHost } from '../../main/native-chat/agent-session-wire/host/structured-agent-session-registry'
import type { StructuredAgentSessionHost } from '../../main/native-chat/agent-session-wire/host/structured-agent-session-host'
import type { RpcContext } from '../../main/runtime/rpc/core'
import { STRUCTURED_AGENT_SESSION_ATTACHMENT_METHODS } from '../../main/runtime/rpc/methods/structured-sessions/attachments/structured-agent-session-attachments'
import { ZULIP_METHODS } from '../../main/runtime/rpc/methods/zulip'
import { ZulipApi, zulipAgent } from '../../main/zulip/zulip-api'
import { ZulipConnector } from '../../main/zulip/zulip-connector'
import { BOT_REPLY_HANDLERS } from '../bots/bot-reply'
import type { HandlerContext } from '../dispatch/dispatch'
import { clientCapabilitiesFor } from '../runtime/connection/websocket-transport'
import { RuntimeClientError } from '../runtime/connection/types'
import { ZULIP_HANDLERS } from './zulip'

const zulip = vi.hoisted(() => ({ connector: null as unknown }))
vi.mock('../../main/zulip/zulip-connector', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  zulipConnector: () => zulip.connector
}))

const SESSION = '54889ba4-947c-4531-8221-8ab6aea262a9'
const BOT = { id: 'ada', name: 'Ada', folderWorkspaceId: 'ada-home' }
const BOT_USER = 42

let dir: string
let uploads: Buffer[] = []
let messages: string[] = []
const server = createServer((request, response) => {
  const chunks: Buffer[] = []
  request.on('data', (chunk: Buffer) => chunks.push(chunk))
  request.on('end', () => {
    const body = Buffer.concat(chunks)
    if (request.url === '/api/v1/user_uploads') {
      // The one part's bytes sit between its headers and the closing boundary.
      const boundary = request.headers['content-type']!.split('boundary=')[1]!
      uploads.push(
        body.subarray(body.indexOf('\r\n\r\n') + 4, body.lastIndexOf(`\r\n--${boundary}--`))
      )
      response.end(JSON.stringify({ result: 'success', url: '/user_uploads/1/film.mp4' }))
      return
    }
    messages.push(new URLSearchParams(body.toString()).get('content') ?? '')
    response.end(JSON.stringify({ result: 'success' }))
  })
})

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'orca-zulip-file-'))
  const listening = Promise.withResolvers<void>()
  server.listen(0, '127.0.0.1', listening.resolve)
  await listening.promise
  const site = { realm: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }
  const user = {
    userId: BOT_USER,
    api: new ZulipApi(site, { email: 'ada@zulip.test', apiKey: 'key' }, zulipAgent(site))
  }
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: posting reads only the login and the roster.
  zulip.connector = Object.assign(new ZulipConnector({} as never), {
    login: {},
    roster: { users: new Map([[BOT.id, user]]), ofUserId: () => user }
  })
  setAgentSessionAttachmentStore(
    new AgentSessionAttachmentStore(join(dir, 'store'), {
      hasSession: (sessionId) => sessionId === SESSION
    })
  )
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: only the bot's chat is looked up.
  setStructuredAgentSessionHost({
    deps: {
      store: { getConversation: () => ({ location: { workspaceId: 'folder:ada-home' } }) }
    }
  } as unknown as StructuredAgentSessionHost)
})

beforeEach(() => {
  uploads = []
  messages = []
  vi.stubEnv('ORCA_AGENT_SESSION_ID', SESSION)
  vi.stubEnv('ORCA_CLI_CWD', '')
  vi.stubEnv('ORCA_PANE_KEY', '')
  vi.spyOn(console, 'log').mockImplementation(() => {})
})

afterAll(async () => {
  setAgentSessionAttachmentStore(null)
  setStructuredAgentSessionHost(null)
  server.closeAllConnections()
  server.close()
  await rm(dir, { recursive: true, force: true })
})

const METHODS = [...ZULIP_METHODS, ...STRUCTURED_AGENT_SESSION_ATTACHMENT_METHODS]

/** A paired CLI's client: each request must fit one message, and the host sees only its bytes. */
const client = {
  call: async (method: string, params: unknown) => {
    const wire = JSON.stringify({ method, params })
    if (Buffer.byteLength(wire) > MAX_LOCAL_RUNTIME_RPC_MESSAGE_BYTES) {
      throw new RuntimeClientError('request_too_large', 'RPC request exceeds the maximum size')
    }
    if (method === 'connector.act') {
      throw new RuntimeClientError('zulip_files_inline', 'Zulip takes files with the reply.')
    }
    const definition = METHODS.find((candidate) => candidate.name === method)!
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: these methods read only these ports.
    const context = {
      clientKind: 'runtime',
      clientCapabilities: clientCapabilitiesFor(method),
      caller: { kind: 'paired-device', deviceId: 'sandbox-cli' },
      pairedDeviceId: method === 'zulip.post' ? undefined : 'sandbox-cli',
      runtime: {
        ensureStructuredAgentSessionHost: async () => {},
        bots: { enabled: () => true, assertEnabled: () => {}, list: () => [BOT] },
        getExternalConversationSeam: () => ({
          replyTarget: () => ({
            key: { source: 'zulip', externalId: `${BOT_USER}:topic:7:films` },
            bot: { botId: BOT.id },
            turnId: null,
            place: '#general > films'
          })
        })
      }
    } as unknown as RpcContext
    const parsed = definition.params!.parse(JSON.parse(wire).params)
    return { id: '1', ok: true, result: await definition.handler(parsed as never, context) }
  }
}

function run(command: string, flags: Record<string, string>): Promise<void> {
  const handler = { ...ZULIP_HANDLERS, ...BOT_REPLY_HANDLERS }[command]!
  return handler({
    flags: new Map(Object.entries(flags)),
    client: client as unknown as HandlerContext['client'],
    cwd: dir,
    json: true
  })
}

it.each([
  ['zulip post', { channel: 'general', topic: 'films', file: 'film.mp4' }],
  ['bot reply', { file: 'film.mp4' }]
])('%s hands Zulip the same bytes of a file over 1 MiB', async (command, flags) => {
  const film = randomBytes(3 * 1024 * 1024 + 5)
  await writeFile(join(dir, 'film.mp4'), film)

  await run(command, flags as Record<string, string>)

  expect(uploads).toHaveLength(1)
  expect(uploads[0]!.equals(film)).toBe(true)
  expect(messages).toEqual(['[film.mp4](/user_uploads/1/film.mp4)'])
})

it('refuses a file over the limit, naming it, before anything is sent', async () => {
  await writeFile(join(dir, 'huge.mp4'), '')
  await truncate(join(dir, 'huge.mp4'), 25 * 1024 * 1024 + 1)

  await expect(run('bot reply', { file: 'huge.mp4' })).rejects.toThrow(
    'huge.mp4 is over the 25 MiB limit'
  )
  expect(uploads).toEqual([])
  expect(messages).toEqual([])
})
