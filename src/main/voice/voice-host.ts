// This host's voice links and where its page is reached; the routes and the minting share them.
import { readFileSync } from 'node:fs'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import type { WebSocketTransportRoutes } from '../runtime/rpc/transports/websocket/ws-transport-routes'
import type { BotRequestAsker } from '../../shared/bots/bot-acts-for'
import type { ConversationKey } from '../external-conversations/external-conversation-types'
import { GPT_LIVE_DEFAULT_BASE_URL } from './gpt-live-protocol'
import { verifyVoiceAdminGrant } from './voice-admin-grant'
import { VoiceLinks, type VoiceGrant } from './voice-links'
import { createVoiceRoutes } from './voice-routes'

const links = new VoiceLinks()
let listenerOrigin: string | null = null

/** A secret file named by env, read per call so a rotated file needs no restart; '' when unset
 *  or unreadable. */
function secretFile(env: string): string {
  const path = process.env[env]
  if (!path) {
    return ''
  }
  try {
    return readFileSync(path, 'utf8').trim()
  } catch {
    return ''
  }
}

function adminOrigin(): string {
  return process.env.ORCA_VOICE_ADMIN_ORIGIN || 'https://admin.urun.sh'
}

export function runtimeVoiceRoutes(runtime: OrcaRuntimeService): WebSocketTransportRoutes {
  return createVoiceRoutes({
    links,
    // Loaded on the first spoken request: the runtime listener starts without the chat machinery.
    runTurn: async (grant, request) =>
      (await import('./voice-bot-turns')).runVoiceTurn(runtime, grant, request),
    gptLive: () => {
      const apiKey = secretFile('ORCA_VOICE_API_KEY_FILE')
      return apiKey
        ? { apiKey, baseUrl: process.env.ORCA_VOICE_LIVE_URL || GPT_LIVE_DEFAULT_BASE_URL }
        : null
    },
    admin: {
      enabled: () => Boolean(process.env.ORCA_VOICE_ADMIN_TOKEN_FILE),
      verify: (grant) =>
        verifyVoiceAdminGrant(
          { origin: adminOrigin(), botToken: secretFile('ORCA_VOICE_ADMIN_TOKEN_FILE') },
          grant
        ),
      origin: adminOrigin,
      bots: () => runtime.bots.list().map((bot) => ({ id: bot.id, name: bot.name }))
    }
  })
}

/** The runtime listener's own address, for links when ORCA_VOICE_URL names no public one. */
export function setVoiceListener(wsEndpoint: string | null): void {
  if (!wsEndpoint) {
    listenerOrigin = null
    return
  }
  const url = new URL(wsEndpoint)
  url.protocol = url.protocol === 'wss:' ? 'https:' : 'http:'
  if (url.hostname === '0.0.0.0' || url.hostname === '[::]') {
    url.hostname = '127.0.0.1'
  }
  listenerOrigin = url.origin
}

/** The one person a Slack turn answers, as the asker every spoken request then carries. */
export function voiceConversationGrant(
  botName: string,
  sessionId: string,
  conversation: ConversationKey | null,
  askedBy: readonly BotRequestAsker[]
): VoiceGrant | string {
  if (!conversation || conversation.source !== 'slack') {
    return 'Voice links open only from a Slack thread someone messaged you in.'
  }
  const [person, ...others] = askedBy
  if (!person || others.length > 0 || person.kind !== 'person' || person.source !== 'slack') {
    return 'Voice links are for one person: this turn answers no single Slack person.'
  }
  const channel = conversation.externalId.split(':')[1]
  if (!person.role || !person.placeKind || !channel) {
    return 'Voice links need to know who asked and where; this turn does not say.'
  }
  return {
    botName,
    target: {
      kind: 'conversation',
      sessionId,
      conversation,
      asker: {
        userId: person.userId,
        ...(person.name ? { name: person.name } : {}),
        role: person.role,
        place: { kind: person.placeKind, id: channel },
        context: []
      }
    }
  }
}

export function mintVoiceLink(grant: VoiceGrant): { url: string; expiresAt: number } {
  const origin = process.env.ORCA_VOICE_URL || listenerOrigin
  if (!origin) {
    throw new Error('voice_unavailable: this Orca serves no network listener for the voice page')
  }
  const { token, expiresAt } = links.mint(grant)
  return { url: new URL(`/voice/${token}`, origin).toString(), expiresAt }
}
