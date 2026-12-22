import { describe, expect, it } from 'vitest'
import { parseZulipExternalId, zulipExternalId, zulipMentions } from './zulip-conversation-key'

describe('zulip conversation keys', () => {
  it('round-trips a topic whose name has colons, and a DM in any order', () => {
    const topic = { kind: 'topic' as const, streamId: 7, topic: 'deploy: 10:30 UTC' }
    expect(parseZulipExternalId(zulipExternalId(12, topic))).toEqual({
      botUserId: 12,
      place: topic
    })
    const dm = zulipExternalId(12, { kind: 'dm', userIds: [9, 3] })
    expect(dm).toBe('12:dm:3,9')
    expect(parseZulipExternalId(dm)).toEqual({
      botUserId: 12,
      place: { kind: 'dm', userIds: [3, 9] }
    })
    expect(parseZulipExternalId('12:topic:7')).toBeNull()
    expect(parseZulipExternalId('x:dm:3')).toBeNull()
  })

  it('reads loud mentions by id or name, never silent ones', () => {
    const names = new Map([['Chief of Staff', 21]])
    expect([
      ...zulipMentions('@**CEO|20** and @**Chief of Staff** but not @_**Product|22**', (name) =>
        names.get(name)
      )
    ]).toEqual([20, 21])
  })
})
