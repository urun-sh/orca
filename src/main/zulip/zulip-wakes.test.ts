import { describe, expect, it } from 'vitest'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import { ZulipApi, zulipAgent } from './zulip-api'
import type { ZulipMessage } from './zulip-conversation-key'
import { ZulipRoster, type ZulipBotUser } from './zulip-roster'
import { wakeOnZulipMessage } from './zulip-wakes'

// A DM Orca refused (its chats were full, or it was restarting) went unanswered: the asker waited.
const site = { realm: 'https://zulip.test' }
const user: ZulipBotUser = {
  botId: 'ceo',
  userId: 36,
  fullName: 'CEO',
  api: new ZulipApi(site, { email: 'ceo-bot@zulip.test', apiKey: 'key' }, zulipAgent(site))
}
const roster = new ZulipRoster(new Map([['ceo', user]]), new Set())
const dm: ZulipMessage = {
  id: 9001,
  sender_id: 35,
  sender_full_name: 'Member',
  sender_email: 'member@zulip.test',
  type: 'private',
  subject: '',
  display_recipient: [
    { id: 35, full_name: 'Member' },
    { id: 36, full_name: 'CEO' }
  ],
  content: '4469 DM proof',
  timestamp: 0
}

/** The seam calls a wake makes: link lookup, then a send to a linked chat or a start. */
type SeamStub = {
  linkedChat: () => unknown
  send?: () => Promise<unknown>
  start?: () => Promise<unknown>
}

async function wake(seam: SeamStub): Promise<string[]> {
  // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: a wake reads only the seam, the bots and the host's ensure; nothing else on the runtime runs.
  const runtime = {
    getExternalConversationSeam: () => seam,
    bots: { enabled: () => true, list: () => [{ id: 'ceo', name: 'CEO', agent: 'claude' }] },
    ensureStructuredAgentSessionHost: async () => undefined
  } as unknown as OrcaRuntimeService
  const told: string[] = []
  await wakeOnZulipMessage(runtime, roster, user, dm, [], async (_place, text) => {
    told.push(text)
  })
  return told
}

describe('a Zulip message Orca refused', () => {
  it('tells its asker it was not taken', async () => {
    const told = await wake({
      linkedChat: () => null,
      start: async () => ({ initial: { outcome: 'refused', reason: 'agent_not_reachable' } })
    })
    expect(told).toEqual([
      "I couldn't take that just now (agent not reachable). Please ask again in a bit."
    ])
  })

  it('stays quiet for a replayed delivery', async () => {
    const told = await wake({
      linkedChat: () => ({}),
      send: async () => ({ outcome: 'refused', reason: 'delivery_id_reused' })
    })
    expect(told).toEqual([])
  })
})
