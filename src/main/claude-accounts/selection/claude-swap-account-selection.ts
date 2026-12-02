import type {
  ClaudeManagedAccountRuntimeSelection,
  ClaudeRateLimitAccountsState
} from '../../../shared/agent-accounts/managed-account-types'
import type { ClaudeAccountSettings } from './claude-account-selection'
import {
  normalizeClaudeRuntimeSelection,
  getSelectedClaudeAccountIdForTarget,
  setSelectedClaudeAccountIdForTarget,
  type ClaudeAccountSelectionTarget
} from './runtime-selection'
import {
  isClaudeSwapAccountId,
  type ClaudeSwapManagedAccountSummary
} from '../../../shared/agent-accounts/claude/claude-swap-account-types'

const CLAUDE_SWAP_NEEDS_SIGN_IN_MESSAGE =
  'Sign in to this Claude account again before selecting it.'

type ClaudeSwapSelectionHost = {
  getSettings: () => ClaudeAccountSettings
  applySelection: (
    previous: ClaudeAccountSettings,
    target: ClaudeAccountSelectionTarget,
    next: Pick<ClaudeAccountSettings, 'activeClaudeManagedAccountId'> & {
      activeClaudeManagedAccountIdsByRuntime: ClaudeManagedAccountRuntimeSelection
    }
  ) => Promise<void>
  selectionApplied: (outcome: 'moved') => void
  refreshUsage: (outgoingAccountId: string | null, target: ClaudeAccountSelectionTarget) => void
  list: () => ClaudeRateLimitAccountsState
}

/** Selecting a cswap slot moves the live default login, then saves that slot as Orca's selection. */
export async function selectClaudeSwapAccount(
  host: ClaudeSwapSelectionHost,
  swap: {
    accounts: () => ClaudeSwapManagedAccountSummary[]
    switchTo: (accountId: string) => Promise<unknown>
  },
  accountId: string
): Promise<ClaudeRateLimitAccountsState> {
  const account = swap.accounts().find((entry) => entry.id === accountId)
  if (!account) {
    throw new Error('That claude-swap account no longer exists.')
  }
  if (account.needsSignIn) {
    throw new Error(CLAUDE_SWAP_NEEDS_SIGN_IN_MESSAGE)
  }
  const settings = host.getSettings()
  const target = { runtime: 'host' as const, wslDistro: null }
  const outgoingAccountId = getSelectedClaudeAccountIdForTarget(settings, target)
  await swap.switchTo(accountId)
  const nextSelection = setSelectedClaudeAccountIdForTarget(
    normalizeClaudeRuntimeSelection(settings),
    accountId,
    target
  )
  try {
    await host.applySelection(settings, target, {
      activeClaudeManagedAccountId: nextSelection.host,
      activeClaudeManagedAccountIdsByRuntime: nextSelection
    })
  } catch (error) {
    // cswap already moved the live login; put it back when it held another slot.
    if (isClaudeSwapAccountId(outgoingAccountId)) {
      await swap
        .switchTo(outgoingAccountId)
        .catch((restoreError: unknown) =>
          console.warn('[claude-swap] Could not restore the previous account:', restoreError)
        )
    }
    throw error
  }
  host.selectionApplied('moved')
  host.refreshUsage(outgoingAccountId, target)
  return host.list()
}
