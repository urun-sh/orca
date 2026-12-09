import { describe, expect, it } from 'vitest'
import { verifyVoiceAdminGrant } from './voice-admin-grant'

function panel(answer: () => Promise<Response>) {
  const calls: { url: string; init: RequestInit | undefined }[] = []
  return {
    calls,
    panel: {
      origin: 'https://admin.example',
      botToken: 'bot-bearer',
      fetch: (async (url: URL | RequestInfo, init?: RequestInit) => {
        calls.push({ url: String(url), init })
        return answer()
      }) as typeof fetch
    }
  }
}

describe('verifyVoiceAdminGrant', () => {
  it('admits whom the panel names, with this host bearer', async () => {
    const { panel: p, calls } = panel(async () => Response.json({ by: 'ana@urun.sh' }))
    expect(await verifyVoiceAdminGrant(p, 'v1.grant.sig')).toBe('ana@urun.sh')
    expect(calls[0].url).toBe('https://admin.example/api/v1/talk/verify')
    expect(new Headers(calls[0].init?.headers).get('authorization')).toBe('Bearer bot-bearer')
    expect(calls[0].init?.body).toBe(JSON.stringify({ grant: 'v1.grant.sig' }))
  })

  it('admits no one when the panel refuses, answers oddly, or cannot be reached', async () => {
    const refused = panel(async () => Response.json({ error: 'no' }, { status: 401 }))
    const odd = panel(async () => Response.json({ by: '' }))
    const down = panel(async () => {
      throw new Error('ECONNREFUSED')
    })
    expect(await verifyVoiceAdminGrant(refused.panel, 'g')).toBeNull()
    expect(await verifyVoiceAdminGrant(odd.panel, 'g')).toBeNull()
    expect(await verifyVoiceAdminGrant(down.panel, 'g')).toBeNull()
    expect(await verifyVoiceAdminGrant({ ...refused.panel, botToken: '' }, 'g')).toBeNull()
    expect(refused.calls.length).toBe(1)
  })
})
