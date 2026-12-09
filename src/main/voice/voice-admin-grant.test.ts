import { describe, expect, it } from 'vitest'
import { signVoiceAdminGrant, verifyVoiceAdminGrant } from './voice-admin-grant'

const secret = 's3cret-shared-with-admin'
const now = 1_700_000_000_000

describe('verifyVoiceAdminGrant', () => {
  it('opens only a live grant this host secret signed', () => {
    const grant = signVoiceAdminGrant(secret, 'ana@urun.sh', now + 60_000)
    expect(verifyVoiceAdminGrant(secret, grant, now)).toEqual({ by: 'ana@urun.sh' })

    expect(verifyVoiceAdminGrant('other-secret', grant, now)).toBeNull()
    expect(verifyVoiceAdminGrant('', grant, now)).toBeNull()
    expect(verifyVoiceAdminGrant(secret, grant, now + 60_000)).toBeNull()
    expect(
      verifyVoiceAdminGrant(
        secret,
        signVoiceAdminGrant(secret, 'ana@urun.sh', now + 86_400_000),
        now
      )
    ).toBeNull()

    const [version, , mac] = grant.split('.')
    const forged = Buffer.from(JSON.stringify({ by: 'mallory', exp: now + 60_000 })).toString(
      'base64url'
    )
    expect(verifyVoiceAdminGrant(secret, `${version}.${forged}.${mac}`, now)).toBeNull()
    expect(verifyVoiceAdminGrant(secret, `${grant}.extra`, now)).toBeNull()
    expect(verifyVoiceAdminGrant(secret, 'garbage', now)).toBeNull()
  })

  it('opens the grant the admin panel signs', () => {
    // The same vector as platform codebase/admin-panel src/urun/__tests__/orcaTalkServer.test.ts.
    const panelGrant =
      'v1.eyJieSI6ImFuYUB1cnVuLnNoIiwiZXhwIjoxNzAwMDAwMzAwMDAwfQ.y7dVnKo39EPwmIFaCtMd9wEJC9fXW_z_cCoemleY-ZU'
    expect(verifyVoiceAdminGrant('orca-voice-test-secret', panelGrant, now)).toEqual({
      by: 'ana@urun.sh'
    })
  })
})
