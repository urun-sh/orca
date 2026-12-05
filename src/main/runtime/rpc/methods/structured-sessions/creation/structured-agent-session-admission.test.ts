import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NEW_CHAT_ADMISSION_CAP,
  NEW_CHAT_ADMISSION_CAP_ENV,
  admitNewChatStart,
  newChatAdmissionCap
} from './structured-agent-session-admission'

describe('admitNewChatStart', () => {
  it('admits below the cap', () => {
    expect(admitNewChatStart({ cap: 16, liveCount: 15 })).toEqual({ admitted: true })
  })

  it('refuses at the cap and logs the cap and live count', () => {
    const log = vi.fn()
    const result = admitNewChatStart({ cap: 16, liveCount: 16, log })

    expect(result.admitted).toBe(false)
    if (result.admitted) {
      return
    }
    expect(result.cap).toBe(16)
    expect(result.liveCount).toBe(16)
    expect(result.refusal.code).toBe('agent_session_admission_capacity')
    expect(result.refusal.details?.reason).toBe('newChatAdmissionCap')
    expect(result.refusal.createAttemptRefusedBeforeCommit).toBe(true)
    expect(result.refusal.message).toContain('16 live agent sessions')
    expect(result.refusal.message).toContain('cap of 16')
    expect(log).toHaveBeenCalledTimes(1)
    expect(log.mock.calls[0][0]).toContain('16 live agent sessions')
  })

  it('refuses above the cap without dropping the request silently', () => {
    const log = vi.fn()
    const result = admitNewChatStart({ cap: 4, liveCount: 5, log })

    expect(result.admitted).toBe(false)
    expect(result.admitted ? null : result.refusal.message).toContain('5 live agent sessions')
    expect(log).toHaveBeenCalledTimes(1)
  })

  it('treats cap 0 as unlimited', () => {
    const log = vi.fn()
    expect(admitNewChatStart({ cap: 0, liveCount: 999, log })).toEqual({ admitted: true })
    expect(log).not.toHaveBeenCalled()
  })
})

describe('newChatAdmissionCap', () => {
  it('defaults to the reaper cap when unset or blank', () => {
    expect(newChatAdmissionCap({})).toBe(DEFAULT_NEW_CHAT_ADMISSION_CAP)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '  ' })).toBe(
      DEFAULT_NEW_CHAT_ADMISSION_CAP
    )
  })

  it('reads a non-negative override', () => {
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '4' })).toBe(4)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '0' })).toBe(0)
  })

  it('keeps the default for a malformed override', () => {
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: 'many' })).toBe(
      DEFAULT_NEW_CHAT_ADMISSION_CAP
    )
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '-1' })).toBe(
      DEFAULT_NEW_CHAT_ADMISSION_CAP
    )
  })
})
