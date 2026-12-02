import type {
  ClaudeManagedAccount,
  ClaudeManagedAccountSummary
} from '../../../shared/agent-accounts/managed-account-types'
import {
  getManagedAccountDisplayName,
  type ManagedAccountDisplayNames
} from '../../../shared/agent-accounts/managed-account-display-names'
import { claudeStateFile, readClaudeFolderLogin } from '../sign-in/claude-account-folder'
import { savedWslClaudeAccountHome } from '../profiles/wsl/claude-profile-wsl-paths'
import type { ClaudeProfileRouter } from '../profiles/routing/claude-profile-router'

type ClaudeSummaryRouter = Pick<
  ClaudeProfileRouter,
  'accountHome' | 'coveredBySystemDefault' | 'userConfigDir'
>

/** A saved account with the login its launch would actually use. */
export function summarizeClaudeAccount(
  router: ClaudeSummaryRouter,
  names: ManagedAccountDisplayNames | null | undefined,
  account: ClaudeManagedAccount
): ClaudeManagedAccountSummary {
  const summary = savedClaudeAccountSummary(names, account)
  if (account.managedAuthRuntime === 'wsl') {
    // Avoid starting stopped distros; only legacy layouts are known to need sign-in.
    return savedWslClaudeAccountHome(account) ? summary : { ...summary, needsSignIn: true }
  }
  const home = router.accountHome(account.id)
  const login = readClaudeFolderLogin(claudeStateFile(home))
  if (login) {
    return {
      ...summary,
      home,
      email: login.email,
      organizationUuid: login.organizationUuid,
      organizationName: login.organizationName
    }
  }
  // Allow System default to supply the login until the account signs in separately.
  return router.coveredBySystemDefault(account.id)
    ? { ...summary, home, runsOnSystemDefault: true }
    : { ...summary, home, needsSignIn: true }
}

export function savedClaudeAccountSummary(
  names: ManagedAccountDisplayNames | null | undefined,
  account: ClaudeManagedAccount
): ClaudeManagedAccountSummary {
  const displayName = getManagedAccountDisplayName(names, 'claude', account.id)
  return {
    id: account.id,
    email: account.email,
    ...(displayName ? { displayName } : {}),
    managedAuthRuntime: account.managedAuthRuntime ?? 'host',
    wslDistro: account.wslDistro ?? null,
    authMethod: account.authMethod ?? 'unknown',
    organizationUuid: account.organizationUuid ?? null,
    organizationName: account.organizationName ?? null,
    createdAt: account.createdAt,
    updatedAt: account.updatedAt,
    lastAuthenticatedAt: account.lastAuthenticatedAt
  }
}
