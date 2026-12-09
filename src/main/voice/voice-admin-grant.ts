// The uRun admin panel's grant to list this host's bots and mint voice links for them: its server
// signs who is signed in and until when with a secret this host shares; nothing else opens it.
//   grant = "v1." + base64url(JSON {by, exp}) + "." + base64url(HMAC-SHA256(secret, "v1." + payload))
import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

// A grant the admin panel signs lives minutes; a longer one is refused, so a leaked one dies soon.
const MAX_GRANT_LIFETIME_MS = 15 * 60_000

const Claims = z.object({ by: z.string().min(1).max(320), exp: z.number().int() })

function signature(secret: string, signed: string): Buffer {
  return createHmac('sha256', secret).update(signed).digest()
}

export function signVoiceAdminGrant(secret: string, by: string, exp: number): string {
  const signed = `v1.${Buffer.from(JSON.stringify({ by, exp })).toString('base64url')}`
  return `${signed}.${signature(secret, signed).toString('base64url')}`
}

/** The signed-in admin a grant names; null when it is not one this host's secret signed, still live. */
export function verifyVoiceAdminGrant(
  secret: string,
  grant: string,
  now = Date.now()
): { by: string } | null {
  if (!secret) {
    return null
  }
  const [version, payload, mac, ...rest] = grant.split('.')
  if (version !== 'v1' || !payload || !mac || rest.length > 0) {
    return null
  }
  const expected = signature(secret, `${version}.${payload}`)
  const given = Buffer.from(mac, 'base64url')
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
    return null
  }
  let claims: z.infer<typeof Claims>
  try {
    claims = Claims.parse(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')))
  } catch {
    return null
  }
  return claims.exp > now && claims.exp - now <= MAX_GRANT_LIFETIME_MS ? { by: claims.by } : null
}
