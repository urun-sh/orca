import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { handToExtension } from './voice-control-door'

const JOIN = '/urun-live join https://meet.google.com/abc-defg-hij --relay ws://x --name CEO'

describe('voice control door: the urun-live extension takes the command past the chat (item 4471)', () => {
  let dataDir: string
  let server: Server | undefined

  afterEach(() => {
    server?.close()
    server = undefined
    rmSync(dataDir, { recursive: true, force: true })
  })

  /** The extension's door as src/control.ts serves it, answering `status`; returns what it was sent. */
  async function door(status: number, token = 't0k3n') {
    dataDir = mkdtempSync(join(tmpdir(), 'voice-door-'))
    const got: { authorization?: string; body?: string }[] = []
    const listening = createServer((request, response) => {
      let body = ''
      request.on('data', (chunk) => (body += chunk))
      request.on('end', () => {
        got.push({ authorization: request.headers.authorization, body })
        response.writeHead(status).end()
      })
    })
    server = listening
    listening.listen(0, '127.0.0.1')
    await once(listening, 'listening')
    const { port } = listening.address() as AddressInfo
    mkdirSync(join(dataDir, 'voice-control'))
    writeFileSync(
      join(dataDir, 'voice-control', 'chat-1.json'),
      JSON.stringify({ port, token, pid: 1 })
    )
    return { got, listening }
  }

  it('hands the chat its command with the door token', async () => {
    const { got } = await door(202)
    expect(await handToExtension('chat-1', JOIN, new AbortController().signal, dataDir)).toBe(true)
    expect(got).toEqual([
      { authorization: 'Bearer t0k3n', body: JSON.stringify({ command: JOIN }) }
    ])
  })

  it('falls back when the session has not started, or the chat has no door', async () => {
    await door(503)
    expect(await handToExtension('chat-1', JOIN, new AbortController().signal, dataDir)).toBe(false)
    expect(await handToExtension('chat-2', JOIN, new AbortController().signal, dataDir)).toBe(false)
  })

  it('falls back on a stale address whose agent is gone', async () => {
    const { listening } = await door(202)
    server = undefined
    listening.close()
    await once(listening, 'close')
    expect(await handToExtension('chat-1', JOIN, new AbortController().signal, dataDir)).toBe(false)
  })
})
