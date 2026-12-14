// A Slack thread rooted at an admin.urun.sh ask post wakes a bot that follows it only for a reply
// that @mentions the bot or comes from the ask's askee (the person it is addressed to) or its
// requester (the bot that filed it): the panel's asks API names both, and a reply's author is
// matched on its Slack user id or display name. Any lookup that fails wakes the bot, as before.
import { accessSync, readFileSync } from 'node:fs'
import type { ConnectorAsker } from '../../shared/connector-asker-contract'
import type { ConnectorConversation } from '../../shared/connectors/connector-cloud-contract'

const ASK_PANEL_LINK = /https:\/\/admin\.urun\.sh\/a\/([A-Za-z0-9-]{8,64})/
const ASKS_API = 'https://admin.urun.sh/api/v1/asks/'
export const ADMIN_BOT_TOKEN_FILE = '/etc/orca/agent-credentials/admin-bot-token'
const REQUESTER_TTL_MS = 5 * 60_000
const LOOKUP_TIMEOUT_MS = 10_000
const MAX_THREADS_KEPT = 500

export type AskThreadWakeDeps = {
  /** The text of the thread's root message; null when the cloud can't give it. */
  readRoot: (
    botId: string,
    conversation: ConnectorConversation,
    rootRef: string,
    signal: AbortSignal
  ) => Promise<string | null>
  /** The asks API's bearer token, read when called; null when this host has none. */
  token?: () => string | null
  fetch?: typeof fetch
  now?: () => number
  warn?: (line: string) => void
}

export type Replier = Pick<ConnectorAsker, 'userId' | 'name' | 'via'>

export type AskThreadWake = {
  /** False once the thread's root is known not to be an ask post (or there is no way to look). */
  mayGate: (key: ConnectorConversation) => boolean
  /** Whether a reply that doesn't @mention the bot wakes it. Never rejects: a failed lookup wakes. */
  wakes: (key: ConnectorConversation, botId: string, asker: Replier | undefined) => Promise<boolean>
}

function readTokenFile(): string | null {
  try {
    return readFileSync(ADMIN_BOT_TOKEN_FILE, 'utf8').trim() || null
  } catch {
    return null
  }
}

function hasTokenFile(): boolean {
  try {
    accessSync(ADMIN_BOT_TOKEN_FILE)
    return true
  } catch {
    return false
  }
}

const letters = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, '')

/** The people an ask names: the one it is addressed to, and the bot or person that filed it. */
export type AskPeople = { askee?: string | undefined; requester?: string | undefined }

/** Whether `wanted` names the person or bot behind `name`: the same name, its first word (a first
 *  name for a full one), or the same without the `orca-` a bot handle carries. */
function namesAuthor(wanted: string, name: string | undefined): boolean {
  const want = letters(wanted)
  const seen = name ? letters(name) : ''
  if (!want || !seen) {
    return false
  }
  const first = letters(name?.trim().split(/\s+/)[0] ?? '')
  const bare = want.startsWith('orca') ? want.slice(4) : want
  return seen === want || seen === bare || first === want || first === bare
}

/** Whether the reply's author is one the ask names: its askee (the person it is addressed to) or
 *  its requester, each by Slack user id, else by display name (or the Orca bot that wrote it). */
export function isAskAuthor(ask: AskPeople, author: Replier): boolean {
  return [ask.askee, ask.requester].some(
    (wanted) =>
      wanted !== undefined &&
      (author.userId === wanted ||
        author.via?.userId === wanted ||
        namesAuthor(wanted, author.name) ||
        namesAuthor(wanted, author.via?.name))
  )
}

/** The thread's root ref (`slack:T:C:ts`) from a link's id (`T:C:ts:UBOT`). */
function rootRefOf(externalId: string): string | null {
  const [team, channel, ts] = externalId.split(':')
  return team && channel && ts ? `slack:${team}:${channel}:${ts}` : null
}

export function rootTextOf(result: unknown, rootRef: string): string | null {
  const messages = (result as { messages?: unknown } | null)?.messages
  if (!Array.isArray(messages)) {
    return null
  }
  for (const message of messages as { ref?: unknown; text?: unknown }[]) {
    if (message?.ref === rootRef && typeof message.text === 'string') {
      return message.text
    }
  }
  return null
}

export function createAskThreadWake(deps: AskThreadWakeDeps): AskThreadWake {
  const token = deps.token ?? readTokenFile
  const call = deps.fetch ?? fetch
  const now = deps.now ?? Date.now
  const warn = deps.warn ?? ((line: string) => console.warn(line))
  // Thread key -> its ask id, or null for a root that isn't an ask post; only answers are kept.
  const roots = new Map<string, string | null>()
  const people = new Map<string, { who: AskPeople; at: number }>()

  async function askOf(key: ConnectorConversation, botId: string): Promise<string | null> {
    const id = JSON.stringify([key.source, key.externalId])
    if (roots.has(id)) {
      return roots.get(id) ?? null
    }
    const rootRef = rootRefOf(key.externalId)
    const text = rootRef
      ? await deps.readRoot(botId, key, rootRef, AbortSignal.timeout(LOOKUP_TIMEOUT_MS))
      : null
    if (text === null) {
      throw new Error('thread root unreadable')
    }
    const askId = ASK_PANEL_LINK.exec(text)?.[1] ?? null
    if (roots.size >= MAX_THREADS_KEPT) {
      roots.delete(roots.keys().next().value as string)
    }
    roots.set(id, askId)
    return askId
  }

  async function askPeopleOf(askId: string): Promise<AskPeople> {
    const cached = people.get(askId)
    if (cached && now() - cached.at < REQUESTER_TTL_MS) {
      return cached.who
    }
    const bearer = token()
    if (!bearer) {
      throw new Error('no admin token')
    }
    const response = await call(`${ASKS_API}${encodeURIComponent(askId)}`, {
      headers: { authorization: `Bearer ${bearer}` },
      signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
    })
    if (response.status !== 200) {
      throw new Error(`asks API answered ${response.status}`)
    }
    const body = (await response.json()) as { ask?: Record<string, unknown> } | null
    const named = (field: string): string | undefined => {
      const value = body?.ask?.[field]
      return typeof value === 'string' && value.trim() ? value : undefined
    }
    const who = { askee: named('askee'), requester: named('requester') }
    if (!who.askee && !who.requester) {
      throw new Error('ask has no askee or requester')
    }
    people.set(askId, { who, at: now() })
    return who
  }

  return {
    mayGate: (key) =>
      roots.get(JSON.stringify([key.source, key.externalId])) !== null &&
      (deps.token !== undefined || hasTokenFile()),
    wakes: async (key, botId, asker) => {
      try {
        const askId = await askOf(key, botId)
        if (askId === null) {
          return true
        }
        if (!asker) {
          throw new Error('reply author unknown')
        }
        return isAskAuthor(await askPeopleOf(askId), asker)
      } catch (error) {
        warn(
          `[connectors] ask thread wake: waking ${botId} in ${key.externalId}: ${error instanceof Error ? error.message : 'lookup failed'}`
        )
        return true
      }
    }
  }
}
