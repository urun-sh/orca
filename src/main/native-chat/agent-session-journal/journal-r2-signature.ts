// The AWS SigV4 request signer for the journal archive's R2 endpoint: path-style, region `auto`.

import { createHash, createHmac } from 'node:crypto'

export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD'
export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

const REGION = 'auto'
const SERVICE = 's3'

export type SignedRequest = { url: URL; headers: Record<string, string> }
type S3Config = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string }

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  )
}

function canonicalQuery(query: Record<string, string>): string {
  return Object.entries(query)
    .map(([key, value]) => [encodeRfc3986(key), encodeRfc3986(value)] as const)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('&')
}

export function signS3Request(
  config: S3Config,
  method: string,
  key: string,
  query: Record<string, string>,
  payloadHash: string,
  extraSigned?: Record<string, string>
): SignedRequest {
  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '')
  const dateStamp = amzDate.slice(0, 8)
  const host = new URL(config.endpoint).host
  const canonicalUri = `/${config.bucket}/${key.split('/').map(encodeRfc3986).join('/')}`
  const headers: Record<string, string> = {
    ...extraSigned,
    host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate
  }
  const sorted = Object.keys(headers).sort()
  const canonicalHeaders = sorted.map((name) => `${name}:${headers[name]!.trim()}\n`).join('')
  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery(query),
    canonicalHeaders,
    sorted.join(';'),
    payloadHash
  ].join('\n')
  const scope = `${dateStamp}/${REGION}/${SERVICE}/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    createHash('sha256').update(canonicalRequest).digest('hex')
  ].join('\n')
  let signingKey = createHmac('sha256', `AWS4${config.secretAccessKey}`).update(dateStamp).digest()
  for (const part of [REGION, SERVICE, 'aws4_request']) {
    signingKey = createHmac('sha256', signingKey).update(part).digest()
  }
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex')
  const encodedQuery = canonicalQuery(query)
  return {
    url: new URL(`${config.endpoint}${canonicalUri}${encodedQuery ? `?${encodedQuery}` : ''}`),
    headers: {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${config.accessKeyId}/${scope}, SignedHeaders=${sorted.join(';')}, Signature=${signature}`
    }
  }
}
