import { EventEmitter } from 'node:events'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { OrchestrationDb } from '../runtime/orchestration/db/orchestration-db'
import '../runtime/orchestration/db/contract-constants'
import '../runtime/orchestration/db/messages/mailbox-routing-page'
import '../runtime/orchestration/db/dispatch-row-writer'
import '../runtime/orchestration/db/attempt-outcome-projection'
import {
  ownerAdjustedOwed,
  selectOwnedMail
} from '../runtime/orchestration/structured-mail-owner-narrowing'
import { setActiveSink } from '../observability/tracer'
import { holdCallHost, hostsLiveCall } from './voice-call-hosts'
import { releaseMailWhenCallsEnd, reportCallDeferredMail } from './voice-call-mail-hold'

const CHAT = 'chat-1'
const MAILBOX = `orca_session_id:${CHAT}`

describe('mail for a chat on a live call', () => {
  let db: OrchestrationDb
  const host = { mailHeld: hostsLiveCall }
  const pass = () =>
    selectOwnedMail(
      { host, getMessageWaiters: () => undefined },
      {
        db,
        mailboxHandle: MAILBOX,
        reservedTypes: undefined,
        sessionId: CHAT,
        waiters: undefined,
        offerable: () => true
      } as Parameters<typeof selectOwnedMail>[1]
    ).map((message) => message.subject)
  const send = (subject: string, type: 'status' | 'escalation' = 'status') =>
    db.insertMessage({ from: 'term_worker', to: MAILBOX, subject, type })

  beforeEach(() => {
    db = new OrchestrationDb(':memory:')
  })
  afterEach(() => {
    db.close()
    setActiveSink(null)
  })

  it('flows to the chat as usual with no call', () => {
    send('first')
    send('second')
    expect(pass()).toEqual(['first', 'second'])
  })

  it('is held while the call runs and delivered, oldest first, once it ends', () => {
    const bridge = new EventEmitter()
    const redrive = vi.fn()
    releaseMailWhenCallsEnd({
      getExistingOrchestrationDb: () => db,
      redriveStructuredSessionMail: redrive
    })
    holdCallHost(CHAT, bridge)
    send('first')
    send('second', 'escalation')

    expect(pass()).toEqual([])
    expect(redrive).not.toHaveBeenCalled()

    bridge.emit('close')
    expect(redrive).toHaveBeenCalledWith(CHAT)
    expect(hostsLiveCall(CHAT)).toBe(false)
    expect(pass()).toEqual(['first', 'second'])
  })

  it('stays held until the last bridge of a chat closes', () => {
    const [one, two] = [new EventEmitter(), new EventEmitter()]
    const redrive = vi.fn()
    releaseMailWhenCallsEnd({
      getExistingOrchestrationDb: () => db,
      redriveStructuredSessionMail: redrive
    })
    holdCallHost(CHAT, one)
    holdCallHost(CHAT, two)
    one.emit('close')
    expect(hostsLiveCall(CHAT)).toBe(true)
    expect(redrive).not.toHaveBeenCalled()
    two.emit('close')
    expect(redrive).toHaveBeenCalledTimes(1)
  })

  it('leaves a card already queued in the chat unavailable while the call runs', () => {
    const bridge = new EventEmitter()
    const queued = () => ownerAdjustedOwed('owed', host, CHAT, ['msg-1'], null)
    expect(queued()).toBe('owed')
    holdCallHost(CHAT, bridge)
    expect(queued()).toBe('unavailable')
    bridge.emit('close')
    expect(queued()).toBe('owed')
  })

  it('records a call-defer span with the mail kind and how long it was held', () => {
    const spans: { name: string; attributes: Record<string, unknown> }[] = []
    setActiveSink({
      push: (record: { name: string; attributes?: Record<string, unknown> }) =>
        spans.push({ name: record.name, attributes: record.attributes ?? {} }),
      flush: () => {},
      close: () => {}
    } as Parameters<typeof setActiveSink>[0])
    send('held', 'escalation')
    const arrived = Date.now()

    expect(reportCallDeferredMail(db, [MAILBOX], CHAT, arrived - 60_000, arrived + 5_000)).toBe(1)

    const [span] = spans.filter((entry) => entry.name === 'agentSession.call-defer')
    expect(span.attributes.kind).toBe('escalation')
    expect(Number(span.attributes.held_ms)).toBeGreaterThanOrEqual(4_000)
    expect(Number(span.attributes.held_ms)).toBeLessThan(15_000)
  })
})
