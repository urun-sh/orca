import type {
  ProviderRateLimits,
  RateLimitWindow
} from '../../agent-usage/rate-limits/rate-limit-types'
import type { ClaudeManagedAccountSummary } from '../managed-account-types'

export const CLAUDE_SWAP_ACCOUNT_ID_PREFIX = 'cswap:'

export const CLAUDE_SWAP_SCHEMA_VERSION = 1

export type ClaudeSwapUsageWindow = {
  /** Null when the usage API reported no utilization figure for this window. */
  pct: number | null
  resetsAt?: string
  countdown?: string
  clock?: string
}

export type ClaudeSwapUsage = {
  fiveHour?: ClaudeSwapUsageWindow
  sevenDay?: ClaudeSwapUsageWindow
}

export type ClaudeSwapPlan = {
  label: string
  tier?: string
  organizationType?: string
  billingType?: string
  subscriptionStatus?: string
  planDisplayName?: string
  expired?: boolean
  fetchedAt?: string
}

export type ClaudeSwapListRow = {
  number: number
  email: string
  organizationName?: string
  organizationUuid?: string
  active: boolean
  usageStatus: string
  usage?: ClaudeSwapUsage | null
  alias?: string
  disabled?: boolean
  threshold?: number
  plan?: ClaudeSwapPlan
  usageFetchedAt?: string
  usageAgeSeconds?: number
  loginExpiresAt?: string
  usageError?: string
  usageRetryAt?: string
}

export type ClaudeSwapList = {
  schemaVersion: number
  activeAccountNumber: number | null
  accounts: ClaudeSwapListRow[]
}

export type ClaudeSwapState =
  | { status: 'disabled' }
  | { status: 'missing'; message: string }
  | { status: 'ready'; message?: string }
  | { status: 'unavailable'; message: string }

/** A cswap account as Orca's Claude roster reports it; `claudeSwap` carries the contract row. */
export type ClaudeSwapManagedAccountSummary = ClaudeManagedAccountSummary & {
  origin: 'cswap'
  /** The cswap slot number, the stable part of its id. */
  number: number
  alias?: string
  disabled?: boolean
  threshold?: number
  plan?: string
  usage?: ClaudeSwapUsage | null
  usageStatus?: string
  usageFetchedAt?: string
  usageAgeSeconds?: number
  loginExpiresAt?: string
  usageError?: string
  usageRetryAt?: string
}

export function claudeSwapAccountId(number: number): string {
  return `${CLAUDE_SWAP_ACCOUNT_ID_PREFIX}${number}`
}

export function claudeSwapAccountNumber(accountId: string): number | null {
  if (!accountId.startsWith(CLAUDE_SWAP_ACCOUNT_ID_PREFIX)) {
    return null
  }
  const value = Number(accountId.slice(CLAUDE_SWAP_ACCOUNT_ID_PREFIX.length))
  return Number.isInteger(value) && value > 0 ? value : null
}

export function isClaudeSwapAccountId(accountId: string | null | undefined): accountId is string {
  return Boolean(accountId && claudeSwapAccountNumber(accountId) !== null)
}

export function isClaudeSwapProvenance(provenance: string | null | undefined): boolean {
  return provenance?.startsWith(CLAUDE_SWAP_ACCOUNT_ID_PREFIX) === true
}

function timestampMs(value: string | undefined): number | null {
  if (!value) {
    return null
  }
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function swapWindow(window: ClaudeSwapUsageWindow | undefined): RateLimitWindow | null {
  if (!window || typeof window.pct !== 'number') {
    return null
  }
  return {
    usedPercent: window.pct,
    windowMinutes: 0,
    resetsAt: timestampMs(window.resetsAt),
    resetDescription: window.clock ?? window.countdown ?? null
  }
}

/** The rate-limit shape Orca renders, built only from cswap's own usage numbers. */
export function claudeSwapRateLimits(
  account: Pick<
    ClaudeSwapManagedAccountSummary,
    'id' | 'number' | 'plan' | 'usage' | 'usageStatus' | 'usageFetchedAt' | 'usageError'
  >,
  windowMinutes: { fiveHour: number; sevenDay: number },
  fallbackUpdatedAt = Date.now()
): ProviderRateLimits {
  const session = swapWindow(account.usage?.fiveHour)
  const weekly = swapWindow(account.usage?.sevenDay)
  const updatedAt = timestampMs(account.usageFetchedAt) ?? fallbackUpdatedAt
  const available = account.usageStatus === 'ok' && (session || weekly)
  const message =
    account.usageStatus === 'token_expired'
      ? 'Claude usage updates the next time Claude runs.'
      : (account.usageError ?? 'Claude usage is unavailable from claude-swap.')
  return {
    provider: 'claude',
    session: session ? { ...session, windowMinutes: windowMinutes.fiveHour } : null,
    weekly: weekly ? { ...weekly, windowMinutes: windowMinutes.sevenDay } : null,
    ...(account.plan ? { planType: account.plan } : {}),
    updatedAt,
    error: available ? null : message,
    status: available ? 'ok' : 'unavailable',
    usageMetadata: {
      source: 'cswap',
      attemptedSources: ['cswap'],
      authProvenance: account.id,
      readingAccount: { accountId: account.id, runtime: 'host', wslDistro: null },
      ...(account.usageFetchedAt ? { lastSuccessfulSource: 'cswap' as const } : {})
    }
  }
}

/** The 5h and 7d window lengths the rate-limit model reports for cswap readings. */
export const CLAUDE_SWAP_WINDOW_MINUTES = { fiveHour: 300, sevenDay: 10_080 } as const

/** Usage a rendered row should show for an account whose source is cswap. */
export function claudeSwapAccountRateLimits(
  account: ClaudeSwapManagedAccountSummary
): ProviderRateLimits {
  return claudeSwapRateLimits(account, CLAUDE_SWAP_WINDOW_MINUTES)
}
