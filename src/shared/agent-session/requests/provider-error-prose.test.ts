import { describe, expect, it } from 'vitest'
import type {
  AgentJournalItemBody,
  AgentJournalRenderItem
} from '../journal/agent-session-journal-types'
import { isProviderErrorProse } from './provider-error-prose'
import { latestStructuredAgentSessionAssistantMessage } from './structured-agent-session-latest-request'
import { structuredAgentSessionTurnReply } from './structured-agent-session-turn-reply'

// Bodies omp wrote into bot chats as the agent's answer on 2026-12-07, which Orca then posted to
// Slack threads as the bot's reply.
const OPENROUTER_403 =
  '403 Key limit exceeded (total limit). Manage it using https://openrouter.ai/workspaces/default/keys/abc $2000.28 of $2000.00 used; does not reset. Limit: Per-API key limit.'
const ANTHROPIC_429 =
  '429 {"type":"error","error":{"type":"rate_limit_error","message":"This request would exceed your account\'s rate limit. Please try again later."},"request_id":"req_011Chmd"} retry-after-ms=269622000'
const OVERLOADED_529 =
  '529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'

const say = (text: string): AgentJournalItemBody => ({
  kind: 'message',
  role: 'assistant',
  blocks: [{ type: 'text', text }]
})
const ask = (text: string): AgentJournalItemBody => ({
  kind: 'message',
  role: 'user',
  blocks: [{ type: 'text', text }]
})
const row = (itemId: string, body: AgentJournalItemBody): AgentJournalRenderItem => ({
  itemId,
  revision: 1,
  sequence: 0,
  observedAt: 0,
  body,
  turnScope: { kind: 'turn', turnItemId: 't' }
})

describe('isProviderErrorProse', () => {
  it.each([OPENROUTER_403, ANTHROPIC_429, OVERLOADED_529, `  ${OPENROUTER_403}\n`])(
    'reads a provider error body as no answer: %s',
    (text) => {
      expect(isProviderErrorProse(text)).toBe(true)
    }
  )

  it.each([
    'Done: 403 Key limit exceeded was the OpenRouter key, now failed over to anthropic.',
    `The provider said:\n${OPENROUTER_403}`,
    '404 rows matched the query; nothing to change.',
    '403 Forbidden on the bucket read, so the backup is unread.',
    'NO_REPLY'
  ])('keeps an answer that mentions or quotes an error: %s', (text) => {
    expect(isProviderErrorProse(text)).toBe(false)
  })
})

describe('a turn whose answer is a provider error', () => {
  it('has no reply when the error was all it said', () => {
    const items = [row('q', ask('status?')), row('e', say(OPENROUTER_403))]
    expect(structuredAgentSessionTurnReply(items, 't')).toEqual({
      prose: '',
      botProse: '',
      toolsRan: false
    })
    expect(latestStructuredAgentSessionAssistantMessage(items)).toBe('')
  })

  it('replies with the answer a fallback model gave after the error', () => {
    const items = [
      row('q', ask('status?')),
      row('e', say(ANTHROPIC_429)),
      row('a', say('ALIVE 2026-12-07T04:07:16Z'))
    ]
    expect(structuredAgentSessionTurnReply(items, 't').botProse).toBe('ALIVE 2026-12-07T04:07:16Z')
    expect(latestStructuredAgentSessionAssistantMessage(items)).toBe('ALIVE 2026-12-07T04:07:16Z')
  })
})
