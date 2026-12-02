import type {
  ClaudeManagedAccount,
  ClaudeManagedAccountSummary,
  ClaudeRateLimitAccountsState
} from '../../../shared/agent-accounts/managed-account-types'
import type { GlobalSettings } from '../../../shared/settings/global-settings-types'
import {
  normalizeManagedAccountDisplayName,
  withManagedAccountDisplayName
} from '../../../shared/agent-accounts/managed-account-display-names'
import type { RateLimitService } from '../../rate-limits/service/rate-limit-service'
import { claudeStateFile, readClaudeFolderLogin } from '../sign-in/claude-account-folder'
import { readClaudeOAuthCredentials } from '../../rate-limits/providers/claude/claude-oauth-credentials'
import { resolveLoginShellEnvironment } from '../../startup/shell-environment/login-shell-environment'
import type { ClaudeRuntimeAuthService } from '../runtime-auth-service'
import {
  getClaudeSelectionTargetForAccount,
  getClaudeWslSelectionKey,
  getSelectedClaudeAccountIdForTarget,
  normalizeClaudeAccountSelectionTarget,
  normalizeClaudeRuntimeSelection,
  pruneInvalidClaudeRuntimeSelection,
  setSelectedClaudeAccountIdForTarget,
  type ClaudeAccountSelectionTarget
} from './runtime-selection'
import { isClaudeSwapAccountId } from '../../../shared/agent-accounts/claude/claude-swap-account-types'
import { selectClaudeSwapAccount } from './claude-swap-account-selection'
import { removeClaudeManagedAccount } from './claude-account-removal'
import { savedClaudeAccountSummary, summarizeClaudeAccount } from './claude-account-summary'
import type { ClaudeSwapService } from '../../claude-swap/claude-swap-service'
import { hostSystemDefaultUsageId } from '../../../shared/agent-accounts/host-system-default-usage'
import {
  claudeSelectionApplier,
  type ClaudeSelectionOutcome
} from './claude-account-selection-sync'

export const CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE =
  'Sign in to this Claude account again before selecting it.'

export type ClaudeAccountSettings = Pick<
  GlobalSettings,
  | 'claudeManagedAccounts'
  | 'activeClaudeManagedAccountId'
  | 'activeClaudeManagedAccountIdsByRuntime'
  | 'managedAccountDisplayNames'
>

export type ClaudeAccountStore = {
  getSettings: () => ClaudeAccountSettings
  updateSettings: (
    patch: Partial<ClaudeAccountSettings>,
    options?: { notifyListeners?: boolean }
  ) => unknown
}

export type ClaudeAccountRuntime = Pick<
  ClaudeRuntimeAuthService,
  'syncForCurrentSelection' | 'publishAll' | 'removeAccountFolder' | 'prepareAccountFolder'
> & {
  router: Pick<
    ClaudeRuntimeAuthService['router'],
    | 'accountHome'
    | 'userConfigDir'
    | 'systemDefaultHome'
    | 'copiedLoginIntoSystemDefault'
    | 'coveredBySystemDefault'
  >
}

export type ClaudeAccountUsage = Pick<
  RateLimitService,
  'evictInactiveClaudeCache' | 'refreshForClaudeAccountChange'
>

export class ClaudeAccountSelection {
  constructor(
    private readonly store: ClaudeAccountStore,
    private readonly rateLimits: ClaudeAccountUsage,
    private readonly runtimeAuth: ClaudeAccountRuntime,
    /** A saved selection reached new launches (`moved`: running agents may need to follow it). */
    private readonly selectionApplied: (outcome: ClaudeSelectionOutcome) => void = () => {},
    private readonly claudeSwap: Pick<
      ClaudeSwapService,
      'accounts' | 'accountIds' | 'state' | 'switchTo'
    > | null = null
  ) {}

  /** Saves and publishes a selection, restoring the earlier one on failure. */
  private readonly applySelection = claudeSelectionApplier(
    () => this.runtimeAuth,
    (patch) => this.saveSettings(patch),
    (outcome) => this.selectionApplied(outcome)
  )

  /** Drop a cswap selection a successful read no longer lists. */
  pruneSavedSelection(): void {
    this.pruneSelection()
  }

  list(): ClaudeRateLimitAccountsState {
    this.pruneSelection()
    const settings = this.store.getSettings()
    const selection = normalizeClaudeRuntimeSelection(settings)
    const accounts = [
      ...settings.claudeManagedAccounts.map((account): ClaudeManagedAccountSummary => {
        try {
          return summarizeClaudeAccount(
            this.runtimeAuth.router,
            settings.managedAccountDisplayNames,
            account
          )
        } catch (error) {
          console.warn('[claude-accounts] Could not read account folder:', error)
          return {
            ...savedClaudeAccountSummary(settings.managedAccountDisplayNames, account),
            needsSignIn: true
          }
        }
      }),
      ...(this.claudeSwap?.accounts() ?? [])
    ].sort((a, b) => b.updatedAt - a.updatedAt)
    const userConfigDir = this.runtimeAuth.router.userConfigDir()
    // Throttle parsing of the large, frequently rewritten personal state file.
    const systemDefault =
      accounts.length > 0 ? readClaudeFolderLogin(claudeStateFile(userConfigDir), 5_000) : null
    return {
      accounts,
      activeAccountId: selection.host,
      activeAccountIdsByRuntime: selection,
      ...(accounts.length > 0
        ? { systemDefaultHome: this.runtimeAuth.router.systemDefaultHome() }
        : {}),
      ...(systemDefault ? { systemDefaultEmail: systemDefault.email } : {}),
      ...(systemDefault?.organizationUuid
        ? { systemDefaultOrganizationUuid: systemDefault.organizationUuid }
        : {}),
      ...(systemDefault && this.runtimeAuth.router.copiedLoginIntoSystemDefault()
        ? { systemDefaultMayBeCopied: true }
        : {}),
      ...(this.claudeSwap ? { claudeSwap: this.claudeSwap.state() } : {})
    }
  }

  remove(accountId: string): Promise<ClaudeRateLimitAccountsState> {
    if (isClaudeSwapAccountId(accountId)) {
      return Promise.reject(new Error('Remove this account with claude-swap.'))
    }
    return removeClaudeManagedAccount(
      {
        getSettings: () => this.store.getSettings(),
        requireAccount: (id) => this.requireAccount(id),
        saveSettings: (patch) => this.saveSettings(patch),
        applySelection: (previous, target, next) => this.applySelection(previous, target, next),
        selectionApplied: (outcome) => this.selectionApplied(outcome),
        refreshUsage: (outgoingAccountId, target) => this.refreshUsage(outgoingAccountId, target),
        removeAccountFolder: (id, target) => this.runtimeAuth.removeAccountFolder(id, target),
        syncForCurrentSelection: (target) => this.runtimeAuth.syncForCurrentSelection(target),
        evictInactiveClaudeCache: (id) => this.rateLimits.evictInactiveClaudeCache(id),
        list: () => this.list()
      },
      accountId
    )
  }

  /** Names only; the account's record, sign-in and selection stay untouched. */
  rename(accountId: string, displayName: string | null): ClaudeRateLimitAccountsState {
    if (isClaudeSwapAccountId(accountId)) {
      throw new Error('Rename this account with claude-swap.')
    }
    this.requireAccount(accountId)
    const names = withManagedAccountDisplayName(
      this.store.getSettings().managedAccountDisplayNames,
      'claude',
      accountId,
      normalizeManagedAccountDisplayName(displayName)
    )
    if (names) {
      this.saveSettings({ managedAccountDisplayNames: names })
    }
    return this.list()
  }

  async select(
    accountId: string | null,
    target?: ClaudeAccountSelectionTarget
  ): Promise<ClaudeRateLimitAccountsState> {
    if (accountId !== null && isClaudeSwapAccountId(accountId)) {
      return this.selectSwap(accountId)
    }
    let effectiveTarget = target
    if (accountId !== null) {
      const account = this.requireAccount(accountId)
      const accountTarget = getClaudeSelectionTargetForAccount(account)
      const requested = normalizeClaudeAccountSelectionTarget(target ?? accountTarget)
      const owned = normalizeClaudeAccountSelectionTarget(accountTarget)
      if (
        requested.runtime !== owned.runtime ||
        (requested.wslDistro !== null &&
          getClaudeWslSelectionKey(requested.wslDistro) !==
            getClaudeWslSelectionKey(owned.wslDistro))
      ) {
        throw new Error('That Claude account belongs to a different runtime.')
      }
      // CLI and paired clients bypass the renderer's sign-in check. An identity file alone can't
      // start Claude, and chats follow the selection on their next start.
      const summary = summarizeClaudeAccount(
        this.runtimeAuth.router,
        this.store.getSettings().managedAccountDisplayNames,
        account
      )
      if (
        summary.needsSignIn ||
        (summary.home && !summary.runsOnSystemDefault && (await accountHoldsNoLogin(summary.home)))
      ) {
        throw new Error(CLAUDE_ACCOUNT_NEEDS_SIGN_IN_MESSAGE)
      }
      effectiveTarget = accountTarget
    }
    const previous = this.store.getSettings()
    const outgoingAccountId = getSelectedClaudeAccountIdForTarget(previous, effectiveTarget)
    const nextSelection = setSelectedClaudeAccountIdForTarget(
      normalizeClaudeRuntimeSelection(previous),
      accountId,
      effectiveTarget
    )
    await this.applySelection(previous, effectiveTarget, {
      activeClaudeManagedAccountId:
        effectiveTarget?.runtime === 'wsl' ? nextSelection.host : accountId,
      activeClaudeManagedAccountIdsByRuntime: nextSelection
    })
    this.selectionApplied('moved')
    // Keep System default's last reading on its row, as an outgoing saved account's is kept.
    this.refreshUsage(
      outgoingAccountId ?? hostSystemDefaultUsageId('claude', effectiveTarget),
      effectiveTarget
    )
    return this.list()
  }

  private selectSwap(accountId: string): Promise<ClaudeRateLimitAccountsState> {
    const swap = this.claudeSwap
    if (!swap) {
      return Promise.reject(new Error('claude-swap accounts are turned off.'))
    }
    return selectClaudeSwapAccount(
      {
        getSettings: () => this.store.getSettings(),
        applySelection: (previous, target, next) => this.applySelection(previous, target, next),
        selectionApplied: (outcome) => this.selectionApplied(outcome),
        refreshUsage: (outgoingAccountId, target) => this.refreshUsage(outgoingAccountId, target),
        list: () => this.list()
      },
      swap,
      accountId
    )
  }

  /** Usage failures must not undo account changes. */
  refreshUsage(
    outgoingAccountId: string | null | undefined,
    target: ClaudeAccountSelectionTarget | undefined
  ): void {
    void this.rateLimits
      .refreshForClaudeAccountChange(outgoingAccountId ?? undefined, target)
      .catch((error: unknown) =>
        console.warn('[claude-accounts] Usage unavailable after account change:', error)
      )
  }

  findAccount(accountId: string): ClaudeManagedAccount | undefined {
    return this.store.getSettings().claudeManagedAccounts.find((entry) => entry.id === accountId)
  }

  requireAccount(accountId: string): ClaudeManagedAccount {
    const account = this.findAccount(accountId)
    if (!account) {
      throw new Error('That Claude account no longer exists.')
    }
    return account
  }

  // Notify every window of selections made by the CLI, paired clients, or other windows.
  saveSettings(patch: Partial<ClaudeAccountSettings>): void {
    this.store.updateSettings(patch, { notifyListeners: true })
  }

  private pruneSelection(): void {
    const settings = this.store.getSettings()
    const current = normalizeClaudeRuntimeSelection(settings)
    const next = pruneInvalidClaudeRuntimeSelection(current, settings.claudeManagedAccounts)
    const swapIds = this.claudeSwap?.accountIds()
    // A failed cswap read is not proof the selected slot vanished.
    if (isClaudeSwapAccountId(current.host) && (swapIds === null || swapIds?.has(current.host))) {
      next.host = current.host
    }
    if (
      next.host !== settings.activeClaudeManagedAccountId ||
      JSON.stringify(next) !== JSON.stringify(current)
    ) {
      this.store.updateSettings({
        activeClaudeManagedAccountId: next.host,
        activeClaudeManagedAccountIdsByRuntime: next
      })
    }
  }
}

/** The read usage already makes for this account; an unreadable store is no answer. */
async function accountHoldsNoLogin(home: string): Promise<boolean> {
  // Claude then keeps every login elsewhere, so an empty account folder proves nothing.
  if ((await resolveLoginShellEnvironment()).CLAUDE_SECURESTORAGE_CONFIG_DIR !== undefined) {
    return false
  }
  const login = await readClaudeOAuthCredentials({
    credentialsFileConfigDir: home,
    keychainConfigDir: home
  })
  return !login.token && !login.hasRefreshableCredentials && !login.unavailable
}
