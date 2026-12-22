// Zulip's REST API as one user (the orca-bots member or a bot), over the tailnet proxy when one is set.
import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'

export type ZulipSite = { realm: string; proxy?: string }
export type ZulipLogin = { email: string; apiKey: string }

type Params = Record<string, string | number | boolean | object | undefined>
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

/** A call's whole deadline: a dead tunnel answers nothing, and a call without one waits forever. */
export const ZULIP_CALL_DEADLINE_MS = 30_000
/** GET /events: Zulip answers a long-poll with a heartbeat within ~45 s, so past this the socket is dead. */
export const ZULIP_POLL_DEADLINE_MS = 90_000
/** A file's POST: 25 MiB through the proxy can outlast an ordinary call. */
export const ZULIP_UPLOAD_DEADLINE_MS = 120_000
// Below the proxy's and Zulip's keep-alive, so an idle socket is closed here before it is reused dead.
const ZULIP_IDLE_SOCKET_MS = 15_000
export const ZULIP_TIMEOUT = 'TIMEOUT'

export class ZulipError extends Error {
  constructor(
    readonly status: number | null,
    readonly code: string,
    message: string
  ) {
    super(message)
  }
}

/** One agent per site, so every user's calls share its tunnel and keep-alive. */
export function zulipAgent(site: ZulipSite): http.Agent {
  const secure = new URL(site.realm).protocol === 'https:'
  const options = {
    keepAlive: true,
    timeout: ZULIP_IDLE_SOCKET_MS,
    // Node 24's own CONNECT tunnel: the tailnet's only door from a pod is the sidecar's proxy.
    ...(site.proxy ? { proxyEnv: { HTTPS_PROXY: site.proxy, HTTP_PROXY: site.proxy } } : {})
  } as http.AgentOptions
  return secure ? new https.Agent(options) : new http.Agent(options)
}

function formValue(value: Params[string]): string {
  return typeof value === 'string' ? value : JSON.stringify(value)
}

function form(params: Params): string {
  const body = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      body.set(key, formValue(value))
    }
  }
  return body.toString()
}

export type ZulipFilePart = { field: string; name: string; bytes: Buffer; type?: string }

function multipart(params: Params, files: ZulipFilePart[]): { body: Buffer; type: string } {
  const boundary = `orca-${randomUUID()}`
  const parts: Buffer[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) {
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${formValue(value)}\r\n`
        )
      )
    }
  }
  for (const file of files) {
    const name = file.name.replace(/["\r\n]/g, '_')
    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${name}"\r\nContent-Type: ${file.type ?? 'application/octet-stream'}\r\n\r\n`
      ),
      file.bytes,
      Buffer.from('\r\n')
    )
  }
  parts.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(parts), type: `multipart/form-data; boundary=${boundary}` }
}

export class ZulipApi {
  constructor(
    readonly site: ZulipSite,
    readonly login: ZulipLogin,
    private readonly agent: http.Agent
  ) {}

  call<T = Record<string, unknown>>(
    method: Method,
    path: string,
    params: Params = {},
    signal?: AbortSignal,
    deadlineMs = ZULIP_CALL_DEADLINE_MS
  ): Promise<T> {
    const query = method === 'GET' || method === 'DELETE' ? form(params) : ''
    const body = query ? undefined : Buffer.from(form(params))
    return this.send<T>(
      method,
      query ? `${path}?${query}` : path,
      body ? { body, type: 'application/x-www-form-urlencoded' } : undefined,
      signal,
      deadlineMs
    )
  }

  /** A form with files: a bot's avatar, an upload. */
  callWithFiles<T = Record<string, unknown>>(
    method: Method,
    path: string,
    params: Params,
    files: ZulipFilePart[],
    signal?: AbortSignal,
    deadlineMs?: number
  ): Promise<T> {
    return this.send<T>(method, path, multipart(params, files), signal, deadlineMs)
  }

  /** Uploads one file; returns the path a message links it by (`/user_uploads/...`). */
  async upload(name: string, bytes: Buffer, signal?: AbortSignal): Promise<string> {
    const answer = await this.callWithFiles<{ url: string }>(
      'POST',
      '/user_uploads',
      {},
      [{ field: 'file', name, bytes }],
      signal,
      ZULIP_UPLOAD_DEADLINE_MS
    )
    return answer.url
  }

  private send<T>(
    method: Method,
    path: string,
    payload: { body: Buffer; type: string } | undefined,
    signal?: AbortSignal,
    deadlineMs = ZULIP_CALL_DEADLINE_MS
  ): Promise<T> {
    const url = new URL(`/api/v1${path}`, this.site.realm)
    const auth = Buffer.from(`${this.login.email}:${this.login.apiKey}`).toString('base64')
    const transport = url.protocol === 'https:' ? https : http
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const request = transport.request(
      url,
      {
        method,
        agent: this.agent,
        signal,
        headers: {
          authorization: `Basic ${auth}`,
          'user-agent': 'Orca',
          ...(payload
            ? { 'content-type': payload.type, 'content-length': payload.body.length }
            : {})
        }
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('error', reject)
        response.on('end', () => {
          const status = response.statusCode ?? 0
          let parsed: { result?: string; code?: string; msg?: string }
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          } catch {
            reject(new ZulipError(status, 'BAD_RESPONSE', `Zulip answered HTTP ${status}`))
            return
          }
          if (parsed.result === 'success') {
            resolve(parsed as T)
            return
          }
          reject(
            new ZulipError(
              status,
              parsed.code ?? 'BAD_REQUEST',
              parsed.msg ?? `Zulip answered HTTP ${status}`
            )
          )
        })
      }
    )
    request.on('error', (error) =>
      reject(signal?.aborted ? error : new ZulipError(null, 'UNREACHABLE', error.message))
    )
    // Rejected first, so the destroy's own error is not what the caller sees.
    const deadline = setTimeout(() => {
      reject(new ZulipError(null, ZULIP_TIMEOUT, `Zulip did not answer within ${deadlineMs} ms`))
      request.destroy()
    }, deadlineMs)
    request.end(payload?.body)
    return promise.finally(() => clearTimeout(deadline))
  }
}
