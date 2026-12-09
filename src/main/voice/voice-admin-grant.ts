// The uRun admin panel's grant to list this host's bots and mint voice links for them. Only the
// panel signs and opens it: this host sends it back with its own bot bearer and learns whom it names.
import { z } from 'zod'

const VERIFY_TIMEOUT_MS = 5_000
const Verified = z.object({ by: z.string().min(1).max(320) })

export type VoiceAdminPanel = {
  origin: string
  botToken: string
  fetch?: typeof fetch
}

/** The signed-in admin the panel says a grant names; null for anything else, failures included. */
export async function verifyVoiceAdminGrant(
  panel: VoiceAdminPanel,
  grant: string
): Promise<string | null> {
  if (!panel.botToken || !grant) {
    return null
  }
  try {
    const response = await (panel.fetch ?? fetch)(new URL('/api/v1/talk/verify', panel.origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${panel.botToken}`, 'content-type': 'application/json' },
      body: JSON.stringify({ grant }),
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    })
    return response.ok ? (Verified.safeParse(await response.json()).data?.by ?? null) : null
  } catch {
    return null
  }
}
