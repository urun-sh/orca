import type { ProviderRateLimits } from '../../../../shared/agent-usage/rate-limits/rate-limit-types'
import { isClaudeSwapProvenance } from '../../../../shared/agent-accounts/claude/claude-swap-account-types'
import { makeClaudeUsageResult } from './claude-usage-result'

/** Use the selected cswap slot's cached reading and never fall through to an Anthropic poll for it. */
export function currentClaudeSwapReading(
  provenance: string,
  reading: ProviderRateLimits | null
): ProviderRateLimits | null {
  if (reading) {
    return reading
  }
  if (!isClaudeSwapProvenance(provenance)) {
    return null
  }
  return makeClaudeUsageResult('unavailable', 'claude-swap has no reading for this account yet.', {
    failureKind: 'usage-unavailable',
    attemptedSources: ['cswap'],
    authProvenance: provenance,
    readingAccount: { accountId: provenance, runtime: 'host', wslDistro: null }
  })
}
