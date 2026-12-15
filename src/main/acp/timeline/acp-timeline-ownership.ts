import type { AcpDialect } from '../acp-dialects/acp-dialect'
import type { SessionUpdate } from '../generated/acp-protocol.generated'
import { AcpItemOwnership } from './acp-item-ownership'
import { AcpToolTimeline } from './acp-tool-timeline'
import { AcpTurnMessages } from './acp-turn-messages'

export class AcpTimelineOwnership {
  private readonly items = new AcpItemOwnership()
  readonly tools: AcpToolTimeline
  readonly messages: AcpTurnMessages
  disposed = false
  private replyEnded?: string

  constructor(private readonly dialect: AcpDialect) {
    this.tools = new AcpToolTimeline(this.items)
    this.messages = new AcpTurnMessages(this.items)
  }

  /** `owner` keeps message chunks; output after the dialect's reply-end mark reopens `turn`'s reply. */
  observe(
    owner: string | undefined,
    turn: string | undefined,
    update: SessionUpdate | undefined,
    opens: boolean
  ): void {
    this.messages.observe(owner, update)
    if (opens) {
      this.replyEnded = undefined
    } else if (turn !== undefined && update && this.dialect.replyEnd?.(update)) {
      this.replyEnded = turn
    }
  }

  /** The reply ended and no call runs, so only background work holds the turn open. */
  get awaitsOnlyBackgroundWork(): boolean {
    return this.replyEnded !== undefined && !this.tools.running(this.replyEnded)
  }

  operation(): { settled: (turn: string) => boolean; open: (turn: string) => void } {
    const settled = (turn: string): boolean => this.items.settled(turn)
    return {
      settled,
      open: (turn) => {
        if (!this.disposed && !settled(turn)) {
          this.items.open(turn)
        }
      }
    }
  }

  end(turn: string): void {
    this.tools.end(turn)
    this.messages.end(turn)
    this.items.end(turn)
    if (this.replyEnded === turn) {
      this.replyEnded = undefined
    }
  }

  publication(): (() => void) | undefined {
    return this.items.publication()
  }

  dispose(): void {
    this.disposed = true
    this.tools.dispose()
    this.messages.dispose()
    this.items.dispose()
  }
}
