import type { GlobalSettings } from '../../../../../../shared/settings/global-settings-types'
import type { ClaudeSwapState } from '../../../../../../shared/agent-accounts/claude/claude-swap-account-types'
import { useTranslate } from '@/i18n/use-translate'
import { Label } from '../../../ui/label'
import { Switch } from '../../../ui/switch'
import { SearchableSetting } from '../../section-layout/SearchableSetting'
import type { AccountsPaneSectionModel } from '../accounts-pane-types'

export function ClaudeSwapAccountsSetting({
  settings,
  updateSettings,
  claudeSwap,
  recordFeatureInteraction
}: {
  settings: GlobalSettings
  updateSettings: (updates: Partial<GlobalSettings>) => void
  claudeSwap?: ClaudeSwapState
  recordFeatureInteraction: AccountsPaneSectionModel['recordFeatureInteraction']
}): React.JSX.Element {
  const t = useTranslate()
  const title = t('accounts.claude.swapAccounts.title', 'claude-swap accounts')
  const description = t(
    'accounts.claude.swapAccounts.description',
    'Show the accounts claude-swap manages and switch between them from Orca. Switching runs cswap against your normal Claude login; Orca-managed accounts stay unchanged.'
  )
  const enabled = settings.claudeSwapAccountsEnabled === true
  const problem =
    enabled && claudeSwap && claudeSwap.status !== 'ready' && 'message' in claudeSwap
      ? claudeSwap.message
      : undefined
  return (
    <SearchableSetting
      title={title}
      description={description}
      keywords={['claude', 'swap', 'cswap', 'account', 'rate limit', 'usage']}
      className="space-y-2 py-3"
    >
      <div className="flex items-center justify-between gap-4">
        <div className="min-w-0 flex-1 space-y-0.5">
          <Label htmlFor="claude-swap-accounts">{title}</Label>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        <Switch
          id="claude-swap-accounts"
          checked={enabled}
          onCheckedChange={(checked) => {
            recordFeatureInteraction('usage-tracking')
            updateSettings({ claudeSwapAccountsEnabled: checked })
          }}
        />
      </div>
      {problem ? (
        <p role="status" className="text-xs text-muted-foreground">
          {problem}
        </p>
      ) : null}
    </SearchableSetting>
  )
}
