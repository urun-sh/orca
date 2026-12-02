import type { ClaudeProfileRouter } from './claude-profile-router'
import type { ClaudeRuntimeAuthPreparation } from '../../runtime-auth/runtime-auth-types'
import { HOST_SYSTEM_DEFAULT_USAGE_IDS } from '../../../../shared/agent-accounts/host-system-default-usage'
import { isClaudeSwapAccountId } from '../../../../shared/agent-accounts/claude/claude-swap-account-types'

/** A cswap slot reads its own default login; Orca injects no account folder. */
export function claudeSwapPreparation(
  accountId: string,
  configDir: string
): ClaudeRuntimeAuthPreparation {
  return {
    configDir,
    runtime: 'host',
    wslDistro: null,
    wslLinuxConfigDir: null,
    envPatch: {},
    provenance: accountId,
    readingAccount: { accountId, runtime: 'host', wslDistro: null }
  }
}

/** Usage reads use the same login route as account launches. */
export function claudeAccountUsagePreparation(
  router: Pick<ClaudeProfileRouter, 'coveredBySystemDefault' | 'systemDefaultHome' | 'accountHome'>,
  accountId: string
): ClaudeRuntimeAuthPreparation {
  if (isClaudeSwapAccountId(accountId)) {
    // cswap's list carries these numbers; never poll Anthropic under its slot.
    return claudeSwapPreparation(accountId, router.systemDefaultHome())
  }
  if (
    accountId === HOST_SYSTEM_DEFAULT_USAGE_IDS.claude ||
    router.coveredBySystemDefault(accountId)
  ) {
    // Setting CLAUDE_CONFIG_DIR for System default changes its Keychain identity.
    return {
      configDir: router.systemDefaultHome(),
      envPatch: {},
      provenance: 'system'
    }
  }
  const home = router.accountHome(accountId)
  return {
    configDir: home,
    envPatch: { CLAUDE_CONFIG_DIR: home },
    provenance: `profile:${accountId}`,
    readingAccount: { accountId, runtime: 'host', wslDistro: null }
  }
}
