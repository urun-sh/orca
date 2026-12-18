// Who is who on Zulip: the credential file, each Orca bot's Zulip user with its key, and the owner.
import { readFile } from 'node:fs/promises'
import type http from 'node:http'
import * as z from 'zod'
import type { Bot } from '../../shared/bot-types'
import { ZulipApi, zulipAgent, type ZulipSite } from './zulip-api'
import { zulipShortName, type ZulipBotRow } from './zulip-bot-users'

/** Beside the host's data; on the surface a symlink to the ESO-synced file. */
export const ZULIP_CREDENTIAL_FILE = 'zulip-bots.json'

const ZulipCredential = z.object({
  realm: z.url(),
  // The orca-bots member: it owns the bot users and reads their keys.
  email: z.string().min(1),
  apiKey: z.string().min(1),
  proxy: z.url().optional(),
  // Emails whose messages count as the owner's; everyone else in the realm is a member.
  owners: z.array(z.string()).default([])
})
export type ZulipCredential = z.infer<typeof ZulipCredential>

/** The file's text, to tell a change, and the credential it holds when it is a valid one. */
export async function readZulipCredential(
  path: string
): Promise<{ text: string | null; credential: ZulipCredential | null }> {
  const text = await readFile(path, 'utf8').catch(() => null)
  if (text === null) {
    return { text, credential: null }
  }
  try {
    const parsed = ZulipCredential.safeParse(JSON.parse(text))
    if (!parsed.success) {
      console.warn('[zulip] credential file is not valid', parsed.error.message)
    }
    return { text, credential: parsed.success ? parsed.data : null }
  } catch {
    console.warn('[zulip] credential file is not JSON')
    return { text, credential: null }
  }
}

/** The realm, reached as the orca-bots member. */
export type ZulipLoggedIn = { site: ZulipSite; agent: http.Agent; admin: ZulipApi }

export function zulipLogIn(credential: ZulipCredential): ZulipLoggedIn {
  const site = {
    realm: credential.realm,
    ...(credential.proxy ? { proxy: credential.proxy } : {})
  }
  const agent = zulipAgent(site)
  const admin = new ZulipApi(site, { email: credential.email, apiKey: credential.apiKey }, agent)
  return { site, agent, admin }
}

export type ZulipBotUser = { botId: string; userId: number; fullName: string; api: ZulipApi }

export class ZulipRoster {
  private readonly byUserId: Map<number, ZulipBotUser>

  constructor(
    readonly users: ReadonlyMap<string, ZulipBotUser>,
    private readonly owners: ReadonlySet<number>
  ) {
    this.byUserId = new Map([...users.values()].map((user) => [user.userId, user]))
  }

  ofUserId(userId: number): ZulipBotUser | undefined {
    return this.byUserId.get(userId)
  }

  isOwner(userId: number): boolean {
    return this.owners.has(userId)
  }

  /** One of ours, or any Zulip bot (their emails all end `-bot@<realm>`): never a person asking. */
  isBot(userId: number, email: string): boolean {
    return this.byUserId.has(userId) || /-bot@/.test(email)
  }

  idOfName(name: string): number | undefined {
    const lower = name.toLowerCase()
    return [...this.users.values()].find((user) => user.fullName.toLowerCase() === lower)?.userId
  }
}

/** The member's bots matched to Orca bots by short name, and which realm users are the owner. */
export async function loadZulipRoster(
  login: ZulipLoggedIn,
  credential: ZulipCredential,
  bots: readonly Bot[],
  signal: AbortSignal
): Promise<ZulipRoster> {
  const [{ bots: owned }, { members }] = await Promise.all([
    login.admin.call<{ bots: ZulipBotRow[] }>('GET', '/bots', {}, signal),
    login.admin.call<{
      members: { user_id: number; email: string; delivery_email?: string }[]
    }>('GET', '/users', {}, signal)
  ])
  const idOfEmail = new Map(members.map((member) => [member.email, member.user_id]))
  const ownerEmails = new Set(credential.owners.map((email) => email.toLowerCase()))
  const owners = new Set(
    members
      .filter((member) => ownerEmails.has((member.delivery_email ?? member.email).toLowerCase()))
      .map((member) => member.user_id)
  )
  const users = new Map<string, ZulipBotUser>()
  for (const bot of bots) {
    const row = owned.find((entry) => entry.username.startsWith(`${zulipShortName(bot.id)}-bot@`))
    const userId = row && idOfEmail.get(row.username)
    if (row && userId !== undefined) {
      users.set(bot.id, {
        botId: bot.id,
        userId,
        fullName: row.full_name,
        api: new ZulipApi(login.site, { email: row.username, apiKey: row.api_key }, login.agent)
      })
    }
  }
  return new ZulipRoster(users, owners)
}
