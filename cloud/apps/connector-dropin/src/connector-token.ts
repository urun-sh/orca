import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from 'jose'
import { z } from 'zod'

// The connector token Orca's auth mints for a signed-in machine: sub is the account, mid the machine.
const ClaimsSchema = z.object({
  sub: z.string().min(1),
  mid: z.string().min(1).max(128)
})

export type ConnectorTokenCheck =
  | { ok: true; account: string; machine: string }
  | { ok: false; code: string; account?: string }

export type ConnectorTokenVerifier = (token: string) => Promise<ConnectorTokenCheck>

export function createConnectorTokenVerifier(options: {
  keys?: JWTVerifyGetKey
  jwksUrl: string
  issuer: string | undefined
  audience: string | undefined
  allowedAccounts: readonly string[]
}): ConnectorTokenVerifier {
  const keys = options.keys ?? createRemoteJWKSet(new URL(options.jwksUrl))
  const allowed = new Set(options.allowedAccounts)
  return async (token) => {
    try {
      const { payload } = await jwtVerify(token, keys, {
        algorithms: ['ES256'],
        ...(options.issuer ? { issuer: options.issuer } : {}),
        ...(options.audience ? { audience: options.audience } : {})
      })
      const claims = ClaimsSchema.parse(payload)
      // A valid token for any other Orca account is still not ours to serve; its sub is logged so
      // the owner's account id can be read off the first refusal at cutover.
      if (!allowed.has(claims.sub)) {
        return { ok: false, code: 'account', account: claims.sub }
      }
      return { ok: true, account: claims.sub, machine: `${claims.sub}:${claims.mid}` }
    } catch (error) {
      return { ok: false, code: refuseCode(error) }
    }
  }
}

function refuseCode(error: unknown): string {
  if (error instanceof errors.JWTExpired) return 'exp'
  if (error instanceof errors.JWTClaimValidationFailed) return `claim_${error.claim}`
  if (error instanceof errors.JWSSignatureVerificationFailed) return 'signature'
  if (error instanceof errors.JWKSNoMatchingKey) return 'kid'
  if (error instanceof errors.JOSEAlgNotAllowed) return 'alg'
  if (error instanceof z.ZodError) return 'claims'
  if (error instanceof errors.JWKSTimeout) return 'keys_unavailable'
  if (error instanceof errors.JOSEError) return 'malformed'
  return 'keys_unavailable'
}
