import { describe, expect, it } from 'vitest'
import { getLtxFlag } from './automation-ltx-flag'

describe('automations --ltx', () => {
  it('maps --ltx and --no-ltx and leaves absent flags untouched', () => {
    expect(getLtxFlag(new Map())).toBeUndefined()
    expect(getLtxFlag(new Map([['ltx', true]]))).toBe(true)
    expect(getLtxFlag(new Map([['no-ltx', true]]))).toBe(false)
  })

  it('refuses both flags together and a value on either', () => {
    expect(() =>
      getLtxFlag(
        new Map([
          ['ltx', true],
          ['no-ltx', true]
        ])
      )
    ).toThrow('Use either --ltx or --no-ltx, not both.')
    expect(() => getLtxFlag(new Map([['ltx', 'yes']]))).toThrow('--ltx does not take a value')
    expect(() => getLtxFlag(new Map([['no-ltx', 'true']]))).toThrow(
      '--no-ltx does not take a value'
    )
  })
})
