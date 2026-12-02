import { describe, expect, it } from 'vitest'
import {
  claudeSwapManagedAccount,
  parseClaudeSwapList,
  parseClaudeSwapSwitch
} from './claude-swap-json'
import {
  CLAUDE_SWAP_WINDOW_MINUTES,
  claudeSwapRateLimits
} from '../../shared/agent-accounts/claude/claude-swap-account-types'

function list(accounts: unknown[], extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    schemaVersion: 1,
    activeAccountNumber: 2,
    accounts,
    ...extra
  })
}

describe('parseClaudeSwapList', () => {
  it('maps a minimal row and ignores unknown fields', () => {
    const parsed = parseClaudeSwapList(
      list(
        [
          {
            number: 2,
            email: 'you@example.com',
            active: true,
            usageStatus: 'unavailable',
            additiveField: { future: true }
          }
        ],
        { futureTopLevel: 'ignored' }
      )
    )
    expect(parsed.kind).toBe('list')
    if (parsed.kind !== 'list') {
      return
    }
    expect(parsed.value.activeAccountNumber).toBe(2)
    expect(parsed.value.accounts).toEqual([
      {
        number: 2,
        email: 'you@example.com',
        active: true,
        usageStatus: 'unavailable',
        usage: null
      }
    ])
  })

  it('keeps every optional row field and maps its id, alias, plan, and usage', () => {
    const parsed = parseClaudeSwapList(
      list([
        {
          number: 2,
          email: 'you@example.com',
          organizationName: 'Acme',
          organizationUuid: 'org-a1b2',
          active: true,
          usageStatus: 'ok',
          usage: {
            fiveHour: {
              pct: 25,
              resetsAt: '2026-06-22T23:29:59Z',
              countdown: '4h',
              clock: '02:00'
            },
            sevenDay: { pct: 16, resetsAt: '2026-06-26T17:59:59Z' }
          },
          usageFetchedAt: '2026-06-22T19:30:00Z',
          usageAgeSeconds: 15.5,
          alias: 'dev',
          disabled: true,
          threshold: 85,
          loginExpiresAt: '2026-07-01T00:00:00Z',
          plan: { label: 'Max 5x', tier: 'max5x', expired: false }
        }
      ])
    )
    expect(parsed.kind).toBe('list')
    if (parsed.kind !== 'list') {
      return
    }
    const row = parsed.value.accounts[0]!
    expect(row.alias).toBe('dev')
    expect(row.disabled).toBe(true)
    expect(row.threshold).toBe(85)
    expect(row.plan?.label).toBe('Max 5x')
    expect(row.loginExpiresAt).toBe('2026-07-01T00:00:00Z')

    const account = claudeSwapManagedAccount(row, Date.parse('2026-06-22T19:30:00Z'))
    expect(account.id).toBe('cswap:2')
    expect(account.origin).toBe('cswap')
    expect(account.displayName).toBe('dev')
    expect(account.plan).toBe('Max 5x')
    expect(account.disabled).toBe(true)
    expect(account.threshold).toBe(85)
    expect(account.usage?.fiveHour?.pct).toBe(25)
    expect(account.usageFetchedAt).toBe('2026-06-22T19:30:00Z')
    expect(account.usageAgeSeconds).toBe(15.5)
  })

  it('rejects a schemaVersion it does not know', () => {
    const parsed = parseClaudeSwapList(
      JSON.stringify({ schemaVersion: 2, activeAccountNumber: null, accounts: [] })
    )
    expect(parsed).toEqual({
      kind: 'error',
      message: 'claude-swap schemaVersion 2 is not supported.'
    })
  })

  it('surfaces the handled error envelope', () => {
    expect(
      parseClaudeSwapList(
        JSON.stringify({ schemaVersion: 1, error: { type: 'SwitchError', message: 'no login' } })
      )
    ).toEqual({ kind: 'error', message: 'no login' })
  })

  it('keeps token_expired and disabled rows, and marks only dead logins as sign-in needed', () => {
    const parsed = parseClaudeSwapList(
      list([
        {
          number: 1,
          email: 'expired@example.com',
          active: false,
          usageStatus: 'token_expired',
          disabled: true
        },
        {
          number: 2,
          email: 'dead@example.com',
          active: false,
          usageStatus: 'relogin_required'
        }
      ])
    )
    expect(parsed.kind).toBe('list')
    if (parsed.kind !== 'list') {
      return
    }
    const [expired, dead] = parsed.value.accounts
    expect(expired!.disabled).toBe(true)
    expect(expired!.usageStatus).toBe('token_expired')
    expect(claudeSwapManagedAccount(expired!).needsSignIn).toBeUndefined()
    expect(claudeSwapManagedAccount(dead!).needsSignIn).toBe(true)
  })

  it('omits a window whose pct is null and one the account does not have', () => {
    const parsed = parseClaudeSwapList(
      list([
        {
          number: 1,
          email: 'a@example.com',
          active: true,
          usageStatus: 'ok',
          usage: { fiveHour: { pct: null }, sevenDay: { pct: 40 } }
        }
      ])
    )
    expect(parsed.kind).toBe('list')
    if (parsed.kind !== 'list') {
      return
    }
    const account = claudeSwapManagedAccount(parsed.value.accounts[0]!)
    const limits = claudeSwapRateLimits(account, CLAUDE_SWAP_WINDOW_MINUTES)
    expect(limits.session).toBeNull()
    expect(limits.weekly?.usedPercent).toBe(40)
  })

  it('reports missing fiveHour without inventing a session window', () => {
    const parsed = parseClaudeSwapList(
      list([
        {
          number: 1,
          email: 'ultra@example.com',
          active: true,
          usageStatus: 'ok',
          usage: { sevenDay: { pct: 10, resetsAt: '2026-06-26T17:59:59Z' } }
        }
      ])
    )
    expect(parsed.kind).toBe('list')
    if (parsed.kind !== 'list') {
      return
    }
    const limits = claudeSwapRateLimits(
      claudeSwapManagedAccount(parsed.value.accounts[0]!),
      CLAUDE_SWAP_WINDOW_MINUTES
    )
    expect(limits.session).toBeNull()
    expect(limits.weekly?.resetsAt).toBe(Date.parse('2026-06-26T17:59:59Z'))
  })
})

describe('parseClaudeSwapSwitch', () => {
  it('reads a switched result and its from/to refs', () => {
    const parsed = parseClaudeSwapSwitch(
      JSON.stringify({
        schemaVersion: 1,
        switched: true,
        from: { number: 1, email: 'a@example.com' },
        to: { number: 2, email: 'b@example.com' },
        reason: 'switched',
        message: 'Switched'
      })
    )
    expect(parsed).toEqual({
      kind: 'result',
      value: {
        switched: true,
        from: { number: 1, email: 'a@example.com' },
        to: { number: 2, email: 'b@example.com' },
        reason: 'switched',
        message: 'Switched'
      }
    })
  })

  it('keeps switched:false a result, not an error envelope', () => {
    const parsed = parseClaudeSwapSwitch(
      JSON.stringify({
        schemaVersion: 1,
        switched: false,
        from: { number: 2, email: 'b@example.com' },
        to: { number: 2, email: 'b@example.com' },
        reason: 'already-active',
        message: 'Already on Account-2'
      })
    )
    expect(parsed.kind).toBe('result')
    if (parsed.kind === 'result') {
      expect(parsed.value.switched).toBe(false)
      expect(parsed.value.reason).toBe('already-active')
    }
  })
})
