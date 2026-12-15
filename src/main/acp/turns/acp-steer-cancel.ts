/** An agent that leaves a steer's cancel unanswered this long is hung: its held steers never ran. */
export const ACP_STEER_CANCEL_TIMEOUT_MS = 5 * 60_000

/** One cancel per prompt for the steers behind it, bounded by a deadline; failed writes allow a later steer to retry. */
export class AcpSteerCancel<Prompt> {
  private cancelled: Prompt | null = null
  private deadline: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly cancel: () => Promise<void>,
    private readonly hung: (prompt: Prompt) => void
  ) {}

  covers(prompt: Prompt | null): boolean {
    return prompt !== null && this.cancelled === prompt
  }

  cancelFor(prompt: Prompt, holdsSteers: boolean): void {
    if (holdsSteers && this.deadline === null) {
      this.deadline = setTimeout(() => {
        this.deadline = null
        this.hung(prompt)
      }, ACP_STEER_CANCEL_TIMEOUT_MS)
      this.deadline.unref?.()
    }
    if (this.cancelled === prompt) {
      return
    }
    this.cancelled = prompt
    this.cancel().catch(() => {
      if (this.cancelled === prompt) {
        this.cancelled = null
      }
    })
  }

  /** The held steers left: they were withdrawn or the prompt ended. */
  disarm(): void {
    if (this.deadline !== null) {
      clearTimeout(this.deadline)
      this.deadline = null
    }
  }

  /** `prompt` ended; without one, the session did. */
  release(prompt?: Prompt): void {
    if (prompt === undefined || this.cancelled === prompt) {
      this.cancelled = null
    }
    this.disarm()
  }
}
