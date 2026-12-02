import type { ClaudeManagedAccountSummary } from '../../shared/agent-accounts/managed-account-types'
import {
  CLAUDE_SWAP_SCHEMA_VERSION,
  claudeSwapAccountId,
  type ClaudeSwapList,
  type ClaudeSwapListRow,
  type ClaudeSwapPlan,
  type ClaudeSwapUsage,
  type ClaudeSwapUsageWindow,
  type ClaudeSwapManagedAccountSummary
} from '../../shared/agent-accounts/claude/claude-swap-account-types'

export type ClaudeSwapListParse =
  | { kind: 'list'; value: ClaudeSwapList }
  | { kind: 'error'; message: string }

function record(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null
  }
  const result: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value)) {
    result[key] = entry
  }
  return result
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function boolean(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function usageWindow(value: unknown): ClaudeSwapUsageWindow | undefined {
  const window = record(value)
  if (!window) {
    return undefined
  }
  const pct = window.pct === null ? null : finite(window.pct)
  if (pct === undefined) {
    return undefined
  }
  return {
    pct,
    ...(text(window.resetsAt) ? { resetsAt: text(window.resetsAt) } : {}),
    ...(text(window.countdown) ? { countdown: text(window.countdown) } : {}),
    ...(text(window.clock) ? { clock: text(window.clock) } : {})
  }
}

function usage(value: unknown): ClaudeSwapUsage | null {
  const source = record(value)
  if (!source) {
    return null
  }
  const fiveHour = usageWindow(source.fiveHour)
  const sevenDay = usageWindow(source.sevenDay)
  return {
    ...(fiveHour ? { fiveHour } : {}),
    ...(sevenDay ? { sevenDay } : {})
  }
}

function plan(value: unknown): ClaudeSwapPlan | undefined {
  const source = record(value)
  const label = source && text(source.label)
  if (!source || !label) {
    return undefined
  }
  return {
    label,
    ...(text(source.tier) ? { tier: text(source.tier) } : {}),
    ...(text(source.organizationType) ? { organizationType: text(source.organizationType) } : {}),
    ...(text(source.billingType) ? { billingType: text(source.billingType) } : {}),
    ...(text(source.subscriptionStatus)
      ? { subscriptionStatus: text(source.subscriptionStatus) }
      : {}),
    ...(text(source.planDisplayName) ? { planDisplayName: text(source.planDisplayName) } : {}),
    ...(boolean(source.expired) !== undefined ? { expired: boolean(source.expired) } : {}),
    ...(text(source.fetchedAt) ? { fetchedAt: text(source.fetchedAt) } : {})
  }
}

function row(value: unknown): ClaudeSwapListRow | null {
  const source = record(value)
  const number = finite(source?.number)
  const email = text(source?.email)
  if (!source || number === undefined || !Number.isInteger(number) || number < 1 || !email) {
    return null
  }
  return {
    number,
    email,
    organizationName: text(source.organizationName),
    organizationUuid: text(source.organizationUuid),
    active: boolean(source.active) === true,
    usageStatus: text(source.usageStatus) ?? 'unavailable',
    usage: usage(source.usage),
    ...(text(source.alias) ? { alias: text(source.alias) } : {}),
    ...(boolean(source.disabled) !== undefined ? { disabled: boolean(source.disabled) } : {}),
    ...(finite(source.threshold) !== undefined ? { threshold: finite(source.threshold) } : {}),
    ...(plan(source.plan) ? { plan: plan(source.plan) } : {}),
    ...(text(source.usageFetchedAt) ? { usageFetchedAt: text(source.usageFetchedAt) } : {}),
    ...(finite(source.usageAgeSeconds) !== undefined
      ? { usageAgeSeconds: finite(source.usageAgeSeconds) }
      : {}),
    ...(text(source.loginExpiresAt) ? { loginExpiresAt: text(source.loginExpiresAt) } : {}),
    ...(text(source.usageError) ? { usageError: text(source.usageError) } : {}),
    ...(text(source.usageRetryAt) ? { usageRetryAt: text(source.usageRetryAt) } : {})
  }
}

/** Parse one `cswap list --json` (or `status --json`) stdout; additive fields never fail a read. */
export function parseClaudeSwapList(stdout: string): ClaudeSwapListParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { kind: 'error', message: 'claude-swap returned invalid JSON.' }
  }
  const envelope = record(parsed)
  const error = envelope && record(envelope.error)
  if (error) {
    return {
      kind: 'error',
      message: text(error.message) ?? 'claude-swap reported an error.'
    }
  }
  if (!envelope) {
    return { kind: 'error', message: 'claude-swap returned an unexpected JSON payload.' }
  }
  const schemaVersion = finite(envelope.schemaVersion)
  if (schemaVersion !== CLAUDE_SWAP_SCHEMA_VERSION) {
    return {
      kind: 'error',
      message: `claude-swap schemaVersion ${String(envelope.schemaVersion ?? 'missing')} is not supported.`
    }
  }
  if (!Array.isArray(envelope.accounts)) {
    return { kind: 'error', message: 'claude-swap returned no account list.' }
  }
  const activeAccountNumber =
    envelope.activeAccountNumber === null ? null : finite(envelope.activeAccountNumber)
  return {
    kind: 'list',
    value: {
      schemaVersion,
      activeAccountNumber:
        activeAccountNumber === undefined || activeAccountNumber === null
          ? null
          : Math.trunc(activeAccountNumber),
      accounts: envelope.accounts
        .map(row)
        .filter((entry): entry is ClaudeSwapListRow => entry !== null)
    }
  }
}

export type ClaudeSwapSwitchResult = {
  switched: boolean
  from: { number: number | null; email: string } | null
  to: { number: number | null; email: string } | null
  reason: string | null
  message: string | null
}

function accountRef(value: unknown): { number: number | null; email: string } | null {
  const source = record(value)
  if (!source) {
    return null
  }
  const email = text(source.email)
  if (!email) {
    return null
  }
  const number = finite(source.number)
  return { number: number === undefined ? null : Math.trunc(number), email }
}

export type ClaudeSwapSwitchParse =
  | { kind: 'result'; value: ClaudeSwapSwitchResult }
  | { kind: 'error'; message: string }

/** Parse a `cswap switch <selector> --json` payload, including its handled-error envelope. */
export function parseClaudeSwapSwitch(stdout: string): ClaudeSwapSwitchParse {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch {
    return { kind: 'error', message: 'claude-swap returned invalid JSON.' }
  }
  const envelope = record(parsed)
  const error = envelope && record(envelope.error)
  if (error) {
    return {
      kind: 'error',
      message: text(error.message) ?? 'claude-swap could not switch accounts.'
    }
  }
  if (!envelope || boolean(envelope.switched) === undefined) {
    return { kind: 'error', message: 'claude-swap returned an unexpected switch result.' }
  }
  return {
    kind: 'result',
    value: {
      switched: boolean(envelope.switched) === true,
      from: accountRef(envelope.from),
      to: accountRef(envelope.to),
      reason: text(envelope.reason) ?? null,
      message: text(envelope.message) ?? null
    }
  }
}

/** Map one contract row onto Orca's Claude roster, leaving unknown fields behind. */
export function claudeSwapManagedAccount(
  row: ClaudeSwapListRow,
  readAt = Date.now()
): ClaudeSwapManagedAccountSummary {
  const needsSignIn = row.usageStatus === 'no_credentials' || row.usageStatus === 'relogin_required'
  const fetchedAt = row.usageFetchedAt ? Date.parse(row.usageFetchedAt) : Number.NaN
  const timestamp = Number.isFinite(fetchedAt) ? fetchedAt : readAt
  const base: ClaudeManagedAccountSummary = {
    id: claudeSwapAccountId(row.number),
    email: row.email,
    ...(row.alias ? { displayName: row.alias } : {}),
    managedAuthRuntime: 'host',
    wslDistro: null,
    authMethod: row.usageStatus === 'api_key' ? 'unknown' : 'subscription-oauth',
    organizationUuid: row.organizationUuid ?? null,
    organizationName: row.organizationName ?? null,
    createdAt: timestamp,
    updatedAt: timestamp,
    lastAuthenticatedAt: timestamp,
    ...(needsSignIn ? { needsSignIn: true as const } : {})
  }
  return {
    ...base,
    origin: 'cswap',
    number: row.number,
    ...(row.alias ? { alias: row.alias } : {}),
    ...(row.disabled !== undefined ? { disabled: row.disabled } : {}),
    ...(row.threshold !== undefined ? { threshold: row.threshold } : {}),
    ...(row.plan?.label ? { plan: row.plan.label } : {}),
    ...(row.usage ? { usage: row.usage } : {}),
    usageStatus: row.usageStatus,
    ...(row.usageFetchedAt ? { usageFetchedAt: row.usageFetchedAt } : {}),
    ...(row.usageAgeSeconds !== undefined ? { usageAgeSeconds: row.usageAgeSeconds } : {}),
    ...(row.loginExpiresAt ? { loginExpiresAt: row.loginExpiresAt } : {}),
    ...(row.usageError ? { usageError: row.usageError } : {}),
    ...(row.usageRetryAt ? { usageRetryAt: row.usageRetryAt } : {})
  }
}
