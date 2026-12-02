import type {
  ClaudeManagedAccount,
  ClaudeManagedAccountRuntimeSelection,
  ClaudeRateLimitAccountsState
} from '../../../shared/agent-accounts/managed-account-types'
import { withManagedAccountDisplayName } from '../../../shared/agent-accounts/managed-account-display-names'
import {
  getClaudeSelectionTargetForAccount,
  normalizeClaudeRuntimeSelection,
  removeClaudeAccountIdFromSelection,
  type ClaudeAccountSelectionTarget
} from './runtime-selection'
import type { ClaudeAccountSettings } from './claude-account-selection'
import type { ClaudeSelectionOutcome } from './claude-account-selection-sync'

export const CLAUDE_ACCOUNT_FOLDER_IN_USE_MESSAGE =
  "Orca couldn't delete this Claude account's folder. Quit any Claude running in this account, then remove it again."

type ClaudeAccountRemovalHost = {
  getSettings: () => ClaudeAccountSettings
  requireAccount: (accountId: string) => ClaudeManagedAccount
  saveSettings: (patch: Partial<ClaudeAccountSettings>) => void
  applySelection: (
    previous: ClaudeAccountSettings,
    target: ClaudeAccountSelectionTarget,
    next: Pick<ClaudeAccountSettings, 'activeClaudeManagedAccountId'> & {
      activeClaudeManagedAccountIdsByRuntime: ClaudeManagedAccountRuntimeSelection
    }
  ) => Promise<void>
  selectionApplied: (outcome: Extract<ClaudeSelectionOutcome, 'moved' | 'unchanged'>) => void
  refreshUsage: (
    outgoingAccountId: string | null | undefined,
    target: ClaudeAccountSelectionTarget
  ) => void
  removeAccountFolder: (accountId: string, target: ClaudeAccountSelectionTarget) => Promise<void>
  syncForCurrentSelection: (target: ClaudeAccountSelectionTarget) => Promise<void>
  evictInactiveClaudeCache: (accountId: string) => void
  list: () => ClaudeRateLimitAccountsState
}

/** Save the next selection before deleting a folder, so launches never pick it mid-removal. */
export async function removeClaudeManagedAccount(
  host: ClaudeAccountRemovalHost,
  accountId: string
): Promise<ClaudeRateLimitAccountsState> {
  const account = host.requireAccount(accountId)
  const settings = host.getSettings()
  const target = getClaudeSelectionTargetForAccount(account)
  const wasSelected =
    (settings.activeClaudeManagedAccountIdsByRuntime?.host ??
      settings.activeClaudeManagedAccountId) === accountId
  const nextSelection = removeClaudeAccountIdFromSelection(
    normalizeClaudeRuntimeSelection(settings),
    accountId
  )
  await host.applySelection(settings, target, {
    activeClaudeManagedAccountId:
      settings.activeClaudeManagedAccountId === accountId ? null : nextSelection.host,
    activeClaudeManagedAccountIdsByRuntime: nextSelection
  })
  host.selectionApplied(wasSelected ? 'moved' : 'unchanged')
  try {
    await host.removeAccountFolder(accountId, target)
  } catch (error) {
    // Keep the account available to retry folder deletion.
    console.warn('[claude-accounts] Could not delete the account folder:', error)
    throw new Error(CLAUDE_ACCOUNT_FOLDER_IN_USE_MESSAGE)
  }
  // Re-read after the folder delete: a rename may have landed meanwhile.
  const remaining = host.getSettings()
  const names = withManagedAccountDisplayName(
    remaining.managedAccountDisplayNames,
    'claude',
    accountId,
    null
  )
  host.saveSettings({
    claudeManagedAccounts: remaining.claudeManagedAccounts.filter(
      (entry) => entry.id !== accountId
    ),
    ...(names ? { managedAccountDisplayNames: names } : {})
  })
  await host.syncForCurrentSelection(target)
  host.evictInactiveClaudeCache(accountId)
  host.refreshUsage(wasSelected ? accountId : undefined, target)
  return host.list()
}
