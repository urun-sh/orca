import { homedir } from 'node:os'
import type { GlobalSettings } from '../../shared/settings/global-settings-types'
import type { ProviderRateLimits } from '../../shared/agent-usage/rate-limits/rate-limit-types'
import {
  CLAUDE_SWAP_WINDOW_MINUTES,
  claudeSwapAccountNumber,
  claudeSwapRateLimits,
  isClaudeSwapAccountId,
  type ClaudeSwapList,
  type ClaudeSwapManagedAccountSummary,
  type ClaudeSwapState
} from '../../shared/agent-accounts/claude/claude-swap-account-types'
import { getSelectedClaudeAccountIdForTarget } from '../claude-accounts/selection/runtime-selection'
import {
  ClaudeSwapCommandError,
  locateClaudeSwap,
  runClaudeSwapCommand,
  type ClaudeSwapCommandResult
} from './claude-swap-command'
import {
  claudeSwapManagedAccount,
  parseClaudeSwapList,
  parseClaudeSwapSwitch
} from './claude-swap-json'

export type ClaudeSwapSettings = Pick<
  GlobalSettings,
  | 'claudeSwapAccountsEnabled'
  | 'activeClaudeManagedAccountId'
  | 'activeClaudeManagedAccountIdsByRuntime'
>

export type ClaudeSwapStore = {
  getSettings: () => ClaudeSwapSettings
}

type ClaudeSwapSnapshot = {
  list: ClaudeSwapList
  accounts: ClaudeSwapManagedAccountSummary[]
  readAt: number
}

const LIST_TIMEOUT_MS = 15_000
const SWITCH_TIMEOUT_MS = 30_000

export type ClaudeSwapUsageReading = {
  accountId: string
  rateLimits: ProviderRateLimits
}

/** The slice of claude-swap Orca reads: its slot list and the one switch that activates a slot. */
export class ClaudeSwapService {
  private snapshot: ClaudeSwapSnapshot | null = null
  private command: string | null = null
  private errorMessage: string | null = null
  private lastRefreshAt = 0
  private queue: Promise<unknown> = Promise.resolve()

  constructor(
    private readonly store: ClaudeSwapStore,
    private readonly options: {
      env?: NodeJS.ProcessEnv
      home?: string
      platform?: NodeJS.Platform
      listTimeoutMs?: number
      switchTimeoutMs?: number
      run?: (
        program: string,
        args: string[],
        options: { env?: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal }
      ) => Promise<ClaudeSwapCommandResult>
    } = {}
  ) {}

  private get settings(): ClaudeSwapSettings {
    return this.store.getSettings()
  }

  private get enabled(): boolean {
    return this.settings.claudeSwapAccountsEnabled === true
  }

  state(): ClaudeSwapState {
    if (!this.enabled) {
      return { status: 'disabled' }
    }
    if (!this.command) {
      return {
        status: 'missing',
        message: this.errorMessage ?? 'claude-swap was not found on PATH.'
      }
    }
    if (this.errorMessage && !this.snapshot) {
      return { status: 'unavailable', message: this.errorMessage }
    }
    return {
      status: 'ready',
      ...(this.errorMessage ? { message: this.errorMessage } : {})
    }
  }

  /** cswap accounts for the roster; empty while disabled or when no read has succeeded. */
  accounts(): ClaudeSwapManagedAccountSummary[] {
    return this.enabled && this.snapshot ? this.snapshot.accounts : []
  }

  /** Null means "not known": a failed read must not erase a cswap selection. */
  accountIds(): ReadonlySet<string> | null {
    if (!this.enabled) {
      return new Set()
    }
    return this.snapshot ? new Set(this.snapshot.accounts.map((account) => account.id)) : null
  }

  /** The selected cswap slot's usage, read from the cached list rather than Anthropic. */
  selectedUsageReading(): ClaudeSwapUsageReading | null {
    if (!this.enabled || !this.snapshot) {
      return null
    }
    const selected = getSelectedClaudeAccountIdForTarget(this.settings, { runtime: 'host' })
    if (!selected || !isClaudeSwapAccountId(selected)) {
      return null
    }
    const account = this.snapshot.accounts.find((entry) => entry.id === selected)
    if (!account) {
      return null
    }
    return {
      accountId: selected,
      rateLimits: claudeSwapRateLimits(account, CLAUDE_SWAP_WINDOW_MINUTES, this.snapshot.readAt)
    }
  }

  /** Re-read `cswap list --json`; failures stay local and never block a launch. */
  refresh(options: { force?: boolean } = {}): Promise<void> {
    return this.serialize(async () => {
      // The contract serves cached numbers; do not spawn cswap for every roster read.
      if (!options.force && this.snapshot && Date.now() - this.lastRefreshAt < 60_000) {
        return
      }
      if (!this.enabled) {
        this.snapshot = null
        this.errorMessage = null
        return
      }
      if (!this.command) {
        this.command = locateClaudeSwap(
          this.options.env ?? process.env,
          this.options.home ?? homedir(),
          this.options.platform ?? process.platform
        )
      }
      if (!this.command) {
        this.snapshot = null
        this.errorMessage = 'claude-swap was not found on PATH.'
        return
      }
      let result: ClaudeSwapCommandResult
      try {
        result = await (this.options.run ?? runClaudeSwapCommand)(
          this.command,
          ['list', '--json'],
          {
            env: this.options.env ?? process.env,
            timeoutMs: this.options.listTimeoutMs ?? LIST_TIMEOUT_MS
          }
        )
      } catch (error) {
        this.errorMessage = messageOf(error, 'claude-swap could not list accounts.')
        throw error
      }
      const parsed = parseClaudeSwapList(result.stdout)
      if (parsed.kind === 'error') {
        this.errorMessage = parsed.message
        throw new Error(parsed.message)
      }
      if (result.code !== 0) {
        this.errorMessage = `claude-swap exited with code ${result.code ?? 'null'}.`
        throw new Error(this.errorMessage)
      }
      this.errorMessage = null
      this.lastRefreshAt = Date.now()
      this.snapshot = {
        list: parsed.value,
        accounts: parsed.value.accounts
          .map((row) => claudeSwapManagedAccount(row, this.lastRefreshAt))
          .sort((left, right) => left.number - right.number),
        readAt: this.lastRefreshAt
      }
    })
  }

  /** Switch the live default login through cswap; a no-op or error leaves the selection alone. */
  switchTo(accountId: string): Promise<{ from: string | null }> {
    return this.serialize(async () => {
      if (!this.enabled) {
        throw new Error('claude-swap accounts are turned off.')
      }
      const number = claudeSwapAccountNumber(accountId)
      if (number === null) {
        throw new Error('That claude-swap account no longer exists.')
      }
      if (!this.command) {
        this.command = locateClaudeSwap(
          this.options.env ?? process.env,
          this.options.home ?? homedir(),
          this.options.platform ?? process.platform
        )
      }
      if (!this.command) {
        throw new Error('claude-swap was not found on PATH.')
      }
      let result: ClaudeSwapCommandResult
      try {
        result = await (this.options.run ?? runClaudeSwapCommand)(
          this.command,
          ['switch', String(number), '--json'],
          {
            env: this.options.env ?? process.env,
            timeoutMs: this.options.switchTimeoutMs ?? SWITCH_TIMEOUT_MS
          }
        )
      } catch (error) {
        throw new Error(messageOf(error, 'claude-swap could not switch accounts.'))
      }
      const parsed = parseClaudeSwapSwitch(result.stdout)
      if (parsed.kind === 'error') {
        throw new Error(parsed.message)
      }
      if (result.code !== 0 || !parsed.value.switched) {
        throw new Error(
          parsed.value.message ??
            parsed.value.reason ??
            'claude-swap could not switch to that account.'
        )
      }
      const from = parsed.value.from?.email ?? null
      if (this.snapshot) {
        this.snapshot = {
          ...this.snapshot,
          list: { ...this.snapshot.list, activeAccountNumber: number }
        }
      }
      return { from }
    })
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.queue.then(operation, operation)
    this.queue = next.catch(() => {})
    return next
  }
}

function messageOf(error: unknown, fallback: string): string {
  return error instanceof ClaudeSwapCommandError || error instanceof Error
    ? error.message
    : fallback
}
