import { describe, expect, it } from 'vitest'
import { mintVoiceCallLink, verifyVoiceAdminGrant } from './voice-admin-grant'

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
    expect(await verifyVoiceAdminGrant(p, 'v1.grant.sig')).toEqual({
      by: 'ana@urun.sh',
      kind: 'admin'
    })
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

  it('asks once more after a timeout or a 5xx, and no more than that', async () => {
    const answers = [
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      async () => Response.json({ by: 'ana@urun.sh' }),
      async () => new Response('', { status: 503 }),
      async () => Response.json({ by: 'ben@urun.sh' }),
      async () => new Response('', { status: 502 }),
      async () => new Response('', { status: 504 })
    ]
    const flaky = panel(() => answers[flaky.calls.length - 1]())
    expect(await verifyVoiceAdminGrant(flaky.panel, 'g')).toEqual({
      by: 'ana@urun.sh',
      kind: 'admin'
    })
    expect(await verifyVoiceAdminGrant(flaky.panel, 'g')).toEqual({
      by: 'ben@urun.sh',
      kind: 'admin'
    })
    expect(await verifyVoiceAdminGrant(flaky.panel, 'g')).toBeNull()
    expect(flaky.calls.length).toBe(6)
  })

  it("admits a call link's grant only for the bot it names, and sends that bot along", async () => {
    const call = panel(async () =>
      Response.json({ by: 'ana@urun.sh', kind: 'call', botId: 'bot-1' })
    )
    expect(await verifyVoiceAdminGrant(call.panel, 'c1.g', 'bot-1')).toEqual({
      by: 'ana@urun.sh',
      kind: 'call'
    })
    expect(call.calls[0].init?.body).toBe(JSON.stringify({ grant: 'c1.g', botId: 'bot-1' }))
    expect(await verifyVoiceAdminGrant(call.panel, 'c1.g', 'bot-2')).toBeNull()
    expect(await verifyVoiceAdminGrant(call.panel, 'c1.g')).toBeNull()
  })
})

describe('mintVoiceCallLink', () => {
  it("reads the panel's talk/link answer as it ships, with expiresAt in epoch ms", async () => {
    const minted = panel(async () =>
      Response.json(
        {
          url: 'https://admin.example/call/c1.g',
          orcaUrl: 'https://orca.example/',
          grant: 'c1.g',
          botId: 'bot-1',
          expiresAt: 1796806655929,
          signsIn: false
        },
        { status: 201 }
      )
    )
    const call = { botId: 'bot-1', botName: 'Surface', user: 'ana@urun.sh' }
    expect(await mintVoiceCallLink(minted.panel, call)).toEqual({
      url: 'https://admin.example/call/c1.g',
      grant: 'c1.g'
    })
    expect(minted.calls[0].url).toBe('https://admin.example/api/v1/talk/link')
  })
})
