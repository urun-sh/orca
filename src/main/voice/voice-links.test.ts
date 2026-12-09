import { describe, expect, it } from 'vitest'
import { VoiceLinks, type VoiceGrant } from './voice-links'

const grant: VoiceGrant = {
  botName: 'Scout',
  target: { kind: 'chat', botId: 'bot_1', by: 'ana@urun.sh' }
}

describe('VoiceLinks', () => {
  it('opens a link once, only before it expires, and never a token it did not mint', () => {
    let now = 1_000
    const links = new VoiceLinks(() => now, 60_000)
    const { token, expiresAt } = links.mint(grant)
    expect(expiresAt).toBe(61_000)
    expect(token).toMatch(/^[\w-]{43}$/)

    expect(links.claim('not-a-token')).toEqual({ refused: 'unknown' })
    expect(links.peek(token)).toEqual({ grant })
    expect(links.claim(token)).toEqual({ grant })
    expect(links.claim(token)).toEqual({ refused: 'used' })

    const late = links.mint(grant).token
    now = 61_000
    expect(links.claim(late)).toEqual({ refused: 'expired' })
  })
})
