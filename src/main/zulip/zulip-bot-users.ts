// Each Orca bot as a Zulip bot user owned by the orca-bots member: its name, its picture, and a
// subscription to every public channel so a mention there reaches it.
import type { Bot } from '../../shared/bot-types'
import { ZulipError, type ZulipApi } from './zulip-api'

/** A bot the orca-bots member owns, as GET /bots lists it. */
export type ZulipBotRow = { username: string; full_name: string; api_key: string }

const GENERIC_BOT = 1

/** Keyed by the Orca bot's id, so a rename keeps the same Zulip user and its history. */
export function zulipShortName(botId: string): string {
  return `orca-${botId.slice(0, 8).toLowerCase()}`
}

/** A bot user's id by its email: GET /users can miss users made since its cached realm list. */
export async function zulipUserIdOf(
  admin: ZulipApi,
  email: string,
  signal?: AbortSignal
): Promise<number> {
  const { user } = await admin.call<{ user: { user_id: number } }>(
    'GET',
    `/users/${encodeURIComponent(email)}`,
    {},
    signal
  )
  return user.user_id
}

/** One Orca bot's Zulip user after a provision; `error` when Zulip refused it. */
export type ZulipProvisioned = { name: string; email: string; created: boolean; error?: string }

export async function provisionZulipBots(
  admin: ZulipApi,
  bots: readonly Bot[],
  avatarOf: (bot: Bot) => Promise<Buffer | null>
): Promise<ZulipProvisioned[]> {
  const { bots: owned } = await admin.call<{ bots: ZulipBotRow[] }>('GET', '/bots')
  const results: ZulipProvisioned[] = []
  for (const bot of bots) {
    const short = zulipShortName(bot.id)
    const row = owned.find((entry) => entry.username.startsWith(`${short}-bot@`))
    const avatar = await avatarOf(bot).catch(() => null)
    const files = avatar
      ? [{ field: 'file', name: 'avatar.png', bytes: avatar, type: 'image/png' }]
      : []
    try {
      if (row) {
        const userId = await zulipUserIdOf(admin, row.username)
        await admin.callWithFiles('PATCH', `/bots/${userId}`, { full_name: bot.name }, files)
        results.push({ name: bot.name, email: row.username, created: false })
        continue
      }
      const made = await admin.callWithFiles<{ user_id: number }>(
        'POST',
        '/bots',
        { full_name: bot.name, short_name: short, bot_type: GENERIC_BOT },
        files
      )
      const { user } = await admin.call<{ user: { email: string } }>(
        'GET',
        `/users/${made.user_id}`
      )
      results.push({ name: bot.name, email: user.email, created: true })
    } catch (error) {
      results.push({
        name: bot.name,
        email: '',
        created: false,
        error: error instanceof ZulipError ? error.message : String(error)
      })
    }
  }
  await subscribeToPublicChannels(admin)
  return results
}

/** Every bot the member owns into every public channel; Zulip skips subscriptions that exist. */
async function subscribeToPublicChannels(admin: ZulipApi): Promise<void> {
  const [{ streams }, { bots }] = await Promise.all([
    admin.call<{ streams: { name: string; invite_only: boolean }[] }>('GET', '/streams'),
    admin.call<{ bots: ZulipBotRow[] }>('GET', '/bots')
  ])
  const principals = await Promise.all(bots.map((bot) => zulipUserIdOf(admin, bot.username)))
  const channels = streams.filter((stream) => !stream.invite_only).map(({ name }) => ({ name }))
  if (principals.length > 0 && channels.length > 0) {
    await admin.call('POST', '/users/me/subscriptions', { subscriptions: channels, principals })
  }
}
