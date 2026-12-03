// R2 speaks the S3 SigV4 wire protocol. The transport is node:https, not fetch: Electron's main
// process replaces fetch with Chromium's net.fetch, whose request-streaming is not guaranteed.
// Credentials arrive through the environment (ORCA_R2_*), never literals: they name a kind, not a value.

import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { open } from 'node:fs/promises'
import { request as httpsRequest } from 'node:https'
import type { IncomingHttpHeaders } from 'node:http'
import type { Readable } from 'node:stream'
import {
  signS3Request,
  UNSIGNED_PAYLOAD,
  EMPTY_SHA256,
  type SignedRequest
} from './journal-r2-signature'

// R2 accepts one PUT up to 5 GiB; larger archives upload in parts.
const MAX_SINGLE_PUT_BYTES = 5 * 1024 * 1024 * 1024
const MULTIPART_PART_BYTES = 64 * 1024 * 1024
/** Tailing bytes compared against the local file after upload. */
const VERIFY_FOOTER_BYTES = 64 * 1024
/** Response bodies are read for errors and small reads only; anything larger is a failure. */
const MAX_RESPONSE_BYTES = 1024 * 1024

export type JournalR2Config = {
  endpoint: string
  bucket: string
  accessKeyId: string
  secretAccessKey: string
}

export function journalRetentionR2Config(
  env: NodeJS.ProcessEnv = process.env
): JournalR2Config | null {
  const endpoint = env.ORCA_R2_ENDPOINT?.trim()
  const accessKeyId = env.ORCA_R2_ACCESS_KEY_ID?.trim()
  const secretAccessKey = env.ORCA_R2_SECRET_ACCESS_KEY?.trim()
  if (!endpoint || !accessKeyId || !secretAccessKey) {
    return null
  }
  return {
    endpoint,
    bucket: env.ORCA_R2_BUCKET?.trim() || 'urun-orca-state',
    accessKeyId,
    secretAccessKey
  }
}

type S3Response = { status: number; headers: IncomingHttpHeaders; body: Buffer }

export class JournalR2Client {
  constructor(private readonly config: JournalR2Config) {}

  private sign(
    method: string,
    key: string,
    query: Record<string, string>,
    payloadHash: string,
    extraSigned?: Record<string, string>
  ): SignedRequest {
    return signS3Request(this.config, method, key, query, payloadHash, extraSigned)
  }

  /** Streams the file's bytes through one request; the response body stays under the read cap. */
  private send(
    method: string,
    signed: SignedRequest,
    body?: { stream: Readable; bytes: number } | { bytes: string }
  ): Promise<S3Response> {
    return new Promise((resolve, reject) => {
      const { protocol, hostname, port, pathname, search } = signed.url
      const contentLength =
        body === undefined
          ? undefined
          : 'stream' in body
            ? body.bytes
            : Buffer.byteLength(body.bytes)
      const request = httpsRequest(
        {
          method,
          protocol,
          hostname,
          port,
          path: `${pathname}${search}`,
          headers: {
            ...signed.headers,
            ...(contentLength === undefined ? {} : { 'content-length': String(contentLength) })
          }
        },
        (response) => {
          const chunks: Buffer[] = []
          let size = 0
          response.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size <= MAX_RESPONSE_BYTES) {
              chunks.push(chunk)
            }
          })
          response.on('end', () => {
            if (size > MAX_RESPONSE_BYTES) {
              reject(new Error(`journal archive ${method} response exceeded the read cap`))
              return
            }
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body: Buffer.concat(chunks)
            })
          })
          response.on('error', reject)
        }
      )
      request.on('error', reject)
      if (body === undefined) {
        request.end()
      } else if ('stream' in body) {
        body.stream.pipe(request)
        body.stream.on('error', reject)
      } else {
        request.end(body.bytes)
      }
    })
  }

  private async expectOk(method: string, response: Promise<S3Response>): Promise<S3Response> {
    const answered = await response
    if (answered.status >= 200 && answered.status < 300) {
      return answered
    }
    throw new Error(
      `journal archive ${method} failed (${answered.status}): ${answered.body.toString('utf8', 0, 400)}`
    )
  }

  async putObject(key: string, file: string, bytes: number): Promise<void> {
    if (bytes <= MAX_SINGLE_PUT_BYTES) {
      await this.expectOk(
        'PUT',
        this.send('PUT', this.sign('PUT', key, {}, UNSIGNED_PAYLOAD), {
          stream: createReadStream(file),
          bytes
        })
      )
      return
    }
    await this.putMultipart(key, file, bytes)
  }

  async putObjectBytes(key: string, body: string): Promise<void> {
    await this.expectOk(
      'PUT',
      this.send('PUT', this.sign('PUT', key, {}, createHash('sha256').update(body).digest('hex')), {
        bytes: body
      })
    )
  }

  async headObject(key: string): Promise<{ bytes: number } | null> {
    const response = await this.send('HEAD', this.sign('HEAD', key, {}, EMPTY_SHA256))
    if (response.status === 404) {
      return null
    }
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`journal archive head failed (${response.status})`)
    }
    const bytes = Number(response.headers['content-length'])
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      throw new Error('journal archive head returned no content length')
    }
    return { bytes }
  }

  async readRange(key: string, start: number, endInclusive: number): Promise<Buffer> {
    const signed = this.sign('GET', key, {}, EMPTY_SHA256, {
      range: `bytes=${start}-${endInclusive}`
    })
    const response = await this.expectOk('GET', this.send('GET', signed))
    return response.body
  }

  private async putMultipart(key: string, file: string, bytes: number): Promise<void> {
    const partSize = Math.max(MULTIPART_PART_BYTES, Math.ceil(bytes / 9000))
    const begun = await this.expectOk(
      'POST uploads',
      this.send('POST', this.sign('POST', key, { uploads: '' }, UNSIGNED_PAYLOAD))
    )
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(begun.body.toString('utf8'))?.[1]
    if (!uploadId) {
      throw new Error('journal archive multipart upload did not start')
    }
    const parts: { partNumber: number; etag: string }[] = []
    try {
      for (let start = 0, partNumber = 1; start < bytes; start += partSize, partNumber++) {
        const end = Math.min(start + partSize, bytes) - 1
        const response = await this.expectOk(
          'PUT part',
          this.send(
            'PUT',
            this.sign('PUT', key, { partNumber: String(partNumber), uploadId }, UNSIGNED_PAYLOAD),
            { stream: createReadStream(file, { start, end }), bytes: end - start + 1 }
          )
        )
        const etag = response.headers.etag
        if (typeof etag !== 'string') {
          throw new Error(`journal archive part ${partNumber} returned no etag`)
        }
        parts.push({ partNumber, etag: etag.replaceAll('"', '') })
      }
      const complete = `<CompleteMultipartUpload>${parts
        .map(
          (part) =>
            `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>"${part.etag}"</ETag></Part>`
        )
        .join('')}</CompleteMultipartUpload>`
      const text = (
        await this.expectOk(
          'POST complete',
          this.send(
            'POST',
            this.sign(
              'POST',
              key,
              { uploadId },
              createHash('sha256').update(complete).digest('hex')
            ),
            { bytes: complete }
          )
        )
      ).body.toString('utf8')
      if (text.includes('<Error')) {
        throw new Error(`journal archive multipart completion failed: ${text.slice(0, 400)}`)
      }
    } catch (error) {
      await this.expectOk(
        'DELETE',
        this.send('DELETE', this.sign('DELETE', key, { uploadId }, EMPTY_SHA256))
      ).catch(() => undefined)
      throw error
    }
  }
}

export type JournalRetentionUploader = {
  putObject: (key: string, file: string, bytes: number) => Promise<void>
  putObjectBytes: (key: string, body: string) => Promise<void>
  /** Head-object size plus a ranged read of the file's footer, compared against the local file. */
  verifyObject: (key: string, file: string, bytes: number) => Promise<void>
  verifyObjectBytes: (key: string, body: string) => Promise<void>
}

export function createJournalRetentionUploader(
  config: JournalR2Config | null
): JournalRetentionUploader | null {
  if (!config) {
    return null
  }
  const client = new JournalR2Client(config)
  return {
    putObject: (key, file, bytes) => client.putObject(key, file, bytes),
    putObjectBytes: (key, body) => client.putObjectBytes(key, body),
    verifyObjectBytes: async (key, body) => {
      const head = await client.headObject(key)
      if (!head || head.bytes !== Buffer.byteLength(body)) {
        throw new Error('journal archive manifest upload verification failed')
      }
    },
    verifyObject: async (key, file, bytes) => {
      const head = await client.headObject(key)
      if (!head || head.bytes !== bytes) {
        throw new Error(
          `journal archive upload size mismatch: head ${head?.bytes ?? 'missing'} of ${bytes}`
        )
      }
      const footer = Math.min(VERIFY_FOOTER_BYTES, bytes)
      const [remote, local] = await Promise.all([
        client.readRange(key, bytes - footer, bytes - 1),
        readFooter(file, bytes - footer, footer)
      ])
      if (!remote.equals(local)) {
        throw new Error('journal archive upload footer mismatch')
      }
    }
  }
}

async function readFooter(file: string, start: number, length: number): Promise<Buffer> {
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.alloc(length)
    await handle.read(buffer, 0, length, start)
    return buffer
  } finally {
    await handle.close()
  }
}
