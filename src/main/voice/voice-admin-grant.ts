// The uRun admin panel's grants: an admin's, to list this host's bots and call any of them, and a
// call link's ('call'), for one bot and one pre-warmed call. Only the panel signs and opens them:
// this host sends one back with its own bot bearer and learns whom it names.
import { z } from 'zod'

const PANEL_TIMEOUT_MS = 5_000
const Verified = z.object({
  by: z.string().min(1).max(320),
  kind: z.literal('call').optional(),
  botId: z.string().optional()
})
// The panel's own expiresAt is not read: a link lives as long as its warm call.
const Minted = z.object({ url: z.string().url(), grant: z.string().min(1) })

export type VoiceAdminPanel = {
  origin: string
  botToken: string
  fetch?: typeof fetch
}

export type VoiceGrant = { by: string; kind: 'admin' | 'call' }

async function askPanel(panel: VoiceAdminPanel, path: string, body: object): Promise<unknown> {
  const response = await (panel.fetch ?? fetch)(new URL(path, panel.origin), {
    method: 'POST',
    headers: { authorization: `Bearer ${panel.botToken}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(PANEL_TIMEOUT_MS)
  })
  if (!response.ok) {
    throw new Error(`the admin panel answered ${response.status}`)
  }
  return response.json()
}

/** Whom the panel says a grant names, and what it allows; null for anything else, failures
 *  included. A call grant counts only for the bot it was minted for. */
export async function verifyVoiceAdminGrant(
  panel: VoiceAdminPanel,
  grant: string,
  botId?: string
): Promise<VoiceGrant | null> {
  if (!panel.botToken || !grant) {
    return null
  }
  try {
    const verified = Verified.safeParse(
      await askPanel(panel, '/api/v1/talk/verify', { grant, ...(botId ? { botId } : {}) })
    ).data
    if (!verified) {
      return null
    }
    if (verified.kind !== 'call') {
      return { by: verified.by, kind: 'admin' }
    }
    return botId && verified.botId === botId ? { by: verified.by, kind: 'call' } : null
  } catch {
    return null
  }
}

/** A call link for one bot from the panel: its page URL and the grant inside it. */
export async function mintVoiceCallLink(
  panel: VoiceAdminPanel,
  call: { botId: string; botName: string; user: string }
): Promise<{ url: string; grant: string }> {
  if (!panel.botToken) {
    throw new Error('this Orca has no admin panel token, so it cannot mint call links')
  }
  const minted = Minted.safeParse(await askPanel(panel, '/api/v1/talk/link', call)).data
  if (!minted) {
    throw new Error('the admin panel sent back a call link this Orca cannot read')
  }
  return { url: minted.url, grant: minted.grant }
}
