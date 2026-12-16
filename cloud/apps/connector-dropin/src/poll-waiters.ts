/** Wakes a machine's held poll when a delivery for it is queued. */
export class PollWaiters {
  private readonly waiting = new Map<string, Set<() => void>>()

  notify(machine: string): void {
    const waiters = this.waiting.get(machine)
    this.waiting.delete(machine)
    for (const wake of waiters ?? []) wake()
  }

  /** Resolves when notified, after holdMs, or when the request goes away, whichever is first. */
  wait(machine: string, holdMs: number, signal: AbortSignal): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>()
    const waiters = this.waiting.get(machine) ?? new Set<() => void>()
    this.waiting.set(machine, waiters)
    const done = (): void => {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      waiters.delete(done)
      resolve()
    }
    const timer = setTimeout(done, holdMs)
    signal.addEventListener('abort', done, { once: true })
    waiters.add(done)
    return promise
  }
}
