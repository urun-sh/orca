// Zulip's REST API as one user (the orca-bots member or a bot), over the tailnet proxy when one is set.
import http from 'node:http'
import https from 'node:https'
import { randomUUID } from 'node:crypto'

export type ZulipSite = { realm: string; proxy?: string }
export type ZulipLogin = { email: string; apiKey: string }

type Params = Record<string, string | number | boolean | object | undefined>
type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE'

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
    signal?: AbortSignal
  ): Promise<T> {
    const query = method === 'GET' || method === 'DELETE' ? form(params) : ''
    const body = query ? undefined : Buffer.from(form(params))
    return this.send<T>(
      method,
      query ? `${path}?${query}` : path,
      body ? { body, type: 'application/x-www-form-urlencoded' } : undefined,
      signal
    )
  }

  /** A form with files: a bot's avatar, an upload. */
  callWithFiles<T = Record<string, unknown>>(
    method: Method,
    path: string,
    params: Params,
    files: ZulipFilePart[],
    signal?: AbortSignal
  ): Promise<T> {
    return this.send<T>(method, path, multipart(params, files), signal)
  }

  /** Uploads one file; returns the path a message links it by (`/user_uploads/...`). */
  async upload(name: string, bytes: Buffer, signal?: AbortSignal): Promise<string> {
    const answer = await this.callWithFiles<{ url: string }>(
      'POST',
      '/user_uploads',
      {},
      [{ field: 'file', name, bytes }],
      signal
    )
    return answer.url
  }

  private send<T>(
    method: Method,
    path: string,
    payload: { body: Buffer; type: string } | undefined,
    signal?: AbortSignal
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
    request.end(payload?.body)
    return promise
  }
}
