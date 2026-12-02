import type React from 'react'
import type { ClaudeManagedAccountSummary } from '../../../../../shared/agent-accounts/managed-account-types'
import {
  claudeSwapAccountRateLimits,
  type ClaudeSwapManagedAccountSummary
} from '../../../../../shared/agent-accounts/claude/claude-swap-account-types'
import { AccountUsageGauge } from './AccountUsageGauge'

export function findClaudeSwapAccount(
  accounts: readonly ClaudeManagedAccountSummary[],
  accountId: string | null
): ClaudeSwapManagedAccountSummary | undefined {
  return accounts.find(
    (account): account is ClaudeSwapManagedAccountSummary =>
      account.id === accountId && account.origin === 'cswap'
  )
}

/** cswap's list already carries the numbers; render them without an Anthropic read. */
export function ClaudeSwapAccountUsageRow({
  account
}: {
  account: ClaudeSwapManagedAccountSummary
}): React.JSX.Element {
  return <AccountUsageGauge limits={claudeSwapAccountRateLimits(account)} isFetching={false} />
}
