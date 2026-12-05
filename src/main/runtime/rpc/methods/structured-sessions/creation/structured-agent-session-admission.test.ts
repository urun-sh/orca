import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_NEW_CHAT_ADMISSION_CAP,
  NEW_CHAT_ADMISSION_CAP_ENV,
  NewChatAdmissionQueue,
  newChatAdmissionCap
} from './structured-agent-session-admission'

const POLL_MS = 100

function hostAt(live: number, cap = 20) {
  const host = { live, cap, log: vi.fn() }
  const queue = new NewChatAdmissionQueue({
    cap: () => host.cap,
    liveCount: () => host.live,
    log: host.log,
    pollMs: POLL_MS
  })
  return { host, queue }
}

describe('NewChatAdmissionQueue', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it('admits below the cap at once', async () => {
    const { host, queue } = hostAt(19)

    await expect(queue.run(async () => 'started')).resolves.toBe('started')
    expect(host.log).not.toHaveBeenCalled()
  })

  it('queues a start at the cap instead of refusing or launching it', async () => {
    const { host, queue } = hostAt(20)
    const launch = vi.fn(async () => 'started')
    const settled = vi.fn()

    void queue.run(launch).then(settled, settled)
    await vi.advanceTimersByTimeAsync(POLL_MS * 5)

    expect(launch).not.toHaveBeenCalled()
    expect(settled).not.toHaveBeenCalled()
    expect(host.log).toHaveBeenCalledTimes(1)
    expect(host.log.mock.calls[0][0]).toContain('20 live agent sessions at admission cap 20')
  })

  it('runs the 21st start once one of 20 live sessions frees its slot', async () => {
    const { host, queue } = hostAt(20)
    const launch = vi.fn(async () => 'started')

    const started = queue.run(launch)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(launch).not.toHaveBeenCalled()

    host.live = 19
    await vi.advanceTimersByTimeAsync(POLL_MS)

    await expect(started).resolves.toBe('started')
    expect(launch).toHaveBeenCalledTimes(1)
    expect(host.log).toHaveBeenCalledTimes(2)
    expect(host.log.mock.calls[1][0]).toMatch(/admitted after 4\d\dms: 19 live .* cap 20/)
  })

  it('admits waiters in arrival order', async () => {
    const { host, queue } = hostAt(2, 2)
    const order: string[] = []
    const startOf = (name: string) => queue.run(async () => order.push(name))

    const all = Promise.all([startOf('a'), startOf('b'), startOf('c')])
    // A late arrival queues behind the earlier waiters even if a slot looks free.
    host.live = 1
    const late = startOf('late')
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await Promise.all([all, late])

    expect(order).toEqual(['a', 'b', 'c', 'late'])
  })

  it('holds a slot for an admitted start until its launch returns', async () => {
    const { queue } = hostAt(1, 2)
    let finishFirst!: () => void
    const first = queue.run(() => new Promise<void>((resolve) => (finishFirst = resolve)))
    const second = vi.fn(async () => {})

    void queue.run(second)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(second).not.toHaveBeenCalled()

    finishFirst()
    await first
    await vi.advanceTimersByTimeAsync(0)
    expect(second).toHaveBeenCalledTimes(1)
  })

  it('drops a cancelled waiter without it ever taking a slot', async () => {
    const { host, queue } = hostAt(2, 2)
    const cancelled = new AbortController()
    const cancelledLaunch = vi.fn(async () => {})
    const nextLaunch = vi.fn(async () => {})

    const waiting = queue.run(cancelledLaunch, cancelled.signal)
    const next = queue.run(nextLaunch)
    cancelled.abort()
    await expect(waiting).rejects.toThrow()

    host.live = 1
    await vi.advanceTimersByTimeAsync(POLL_MS)
    await next
    expect(cancelledLaunch).not.toHaveBeenCalled()
    expect(nextLaunch).toHaveBeenCalledTimes(1)

    // A slot leaked by the cancelled waiter would make this start wait.
    const after = vi.fn(async () => {})
    await queue.run(after)
    expect(after).toHaveBeenCalledTimes(1)
  })

  it('frees the slot of a start whose launch fails', async () => {
    const { queue } = hostAt(1, 2)

    await expect(queue.run(async () => Promise.reject(new Error('spawn failed')))).rejects.toThrow(
      'spawn failed'
    )
    await expect(queue.run(async () => 'started')).resolves.toBe('started')
  })

  it('never waits when the cap is 0', async () => {
    const { host, queue } = hostAt(999, 0)

    await expect(queue.run(async () => 'started')).resolves.toBe('started')
    expect(host.log).not.toHaveBeenCalled()
  })
})

describe('newChatAdmissionCap', () => {
  it('defaults to 20 when unset or blank', () => {
    expect(DEFAULT_NEW_CHAT_ADMISSION_CAP).toBe(20)
    expect(newChatAdmissionCap({})).toBe(20)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '  ' })).toBe(20)
  })

  it('reads a non-negative override', () => {
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '4' })).toBe(4)
    expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: '0' })).toBe(0)
  })

  it('keeps the default for a malformed override', () => {
    for (const junk of ['many', '-1', '2.5', '1e400']) {
      expect(newChatAdmissionCap({ [NEW_CHAT_ADMISSION_CAP_ENV]: junk })).toBe(20)
    }
  })
})
