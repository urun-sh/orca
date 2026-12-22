import type { SessionUpdate } from '../generated/acp-protocol.generated'
import { AcpItemOwnership } from './acp-item-ownership'
import { AcpToolTimeline } from './acp-tool-timeline'
import { AcpTurnMessages } from './acp-turn-messages'

export class AcpTimelineOwnership {
  private readonly items = new AcpItemOwnership()
  readonly tools: AcpToolTimeline
  readonly messages: AcpTurnMessages
  disposed = false
  private replied?: string

  constructor() {
    this.tools = new AcpToolTimeline(this.items)
    this.messages = new AcpTurnMessages(this.items)
  }

  /** `owner` keeps message chunks; `turn`'s newest output, apart from its background jobs, is its reply or not. */
  observe(
    owner: string | undefined,
    turn: string | undefined,
    update: SessionUpdate | undefined,
    opens: boolean
  ): void {
    this.messages.observe(owner, update)
    const job =
      (update?.sessionUpdate === 'tool_call_update' || update?.sessionUpdate === 'tool_call') &&
      this.tools.backgrounds(update.toolCallId)
    if (opens && !job) {
      this.replied = update?.sessionUpdate === 'agent_message_chunk' ? turn : undefined
    }
  }

  /** The newest output is the reply, no call runs, and a background job of its turn does. A reply
   *  still streaming reads the same: only the agent can say its run ended. */
  get repliedWithJobsRunning(): boolean {
    const turn = this.replied
    return turn !== undefined && this.tools.runsJobs(turn) && !this.tools.running(turn)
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
    if (this.replied === turn) {
      this.replied = undefined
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
