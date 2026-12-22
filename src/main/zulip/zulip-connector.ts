// The bots on Zulip: one Zulip bot user and one event queue per Orca bot. A mention or a DM starts or
// continues that bot's chat through the conversation seam, as a Slack delivery does, and the turn's
// final message posts back as that bot. No Orca Cloud: Zulip is reached straight from this host.
import { randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import type { ConnectorActErrorCode } from '../../shared/connector-action-contract'
import { isQuietBotResult } from '../../shared/bot-quiet-result'
import { runtimeConversationHost } from '../external-conversations/external-conversation-runtime-host'
import type { ExternalConversationSeam } from '../external-conversations/external-conversation-seam'
import type { OrcaRuntimeService } from '../runtime/orca-runtime'
import {
  parseZulipExternalId,
  type ZulipMessage,
  type ZulipPlace
} from './zulip-conversation-key'
import { provisionZulipBots, type ZulipProvisioned } from './zulip-bot-users'
import {
  ZULIP_RETRY_MAX_MS,
  ZULIP_RETRY_MIN_MS,
  listenToZulipQueue,
  zulipBackoff
} from './zulip-event-queue'
import {
  loadZulipRoster,
  readZulipCredential,
  zulipLogIn,
  type ZulipBotUser,
  type ZulipCredential,
  type ZulipLoggedIn,
  type ZulipRoster
} from './zulip-roster'
import { ZULIP_HANDLED_FILE, ZulipHandledMessages, missedZulipMessages } from './zulip-catch-up'
import { wakeOnZulipMessage } from './zulip-wakes'

const CREDENTIAL_CHECK_MS = 60_000
// Zulip's limit is 10000 characters a message.
const MAX_MESSAGE = 9_500

export type ZulipFile = { name: string; bytes: Buffer }

/** A refusal the CLI shows as is: its code is one `orca bot reply` and `orca zulip` know. */
export class ZulipRefusal extends Error {
  constructor(
    readonly code: ConnectorActErrorCode,
    message: string
  ) {
    super(message)
  }
}

/** Long words split on line breaks where they can, so each part is a whole message. */
function messageParts(text: string): string[] {
  const parts: string[] = []
  let rest = text
  while (rest.length > MAX_MESSAGE) {
    const cut = rest.lastIndexOf('\n', MAX_MESSAGE)
    const at = cut > MAX_MESSAGE / 2 ? cut : MAX_MESSAGE
    parts.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\n/, '')
  }
  return rest ? [...parts, rest] : parts
}

export class ZulipConnector {
  private credentialText: string | null = null
  private run: AbortController | null = null
  private login: ZulipLoggedIn | null = null
  private roster: ZulipRoster | null = null
  private watched: { seam: ExternalConversationSeam; release: () => void } | null = null
  // Per conversation, the turn that answered with `orca bot reply`; its end then posts no words.
  private readonly answered = new Map<string, number>()
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(
    private readonly deps: {
      runtime: OrcaRuntimeService
      credentialPath: string
    }
  ) {}

  start(): void {
    void this.check()
    this.timer = setInterval(() => void this.check(), CREDENTIAL_CHECK_MS)
    this.timer.unref?.()
  }

  stop(): void {
    clearInterval(this.timer ?? undefined)
    this.halt()
  }

  /** Whether this host speaks on Zulip. */
  connected(): boolean {
    return this.login !== null
  }

  private halt(): void {
    this.run?.abort()
    this.run = null
    this.watched?.release()
    this.watched = null
    this.login = null
    this.roster = null
  }

  /** A changed or new credential (ESO refreshed it) restarts every queue; a gone one stops them. */
  private async check(): Promise<void> {
    const { text, credential } = await readZulipCredential(this.deps.credentialPath)
    if (text !== this.credentialText) {
      this.credentialText = text
      this.halt()
      if (credential) {
        this.run = new AbortController()
        this.begin(credential, this.run.signal).catch((error: unknown) =>
          console.error('[zulip] could not start', error)
        )
      }
      return
    }
    // Bots added since: their queues start with the next credential change or a provision.
    this.watchSeam()
  }

  private async begin(credential: ZulipCredential, signal: AbortSignal): Promise<void> {
    const login = zulipLogIn(credential)
    this.login = login
    let roster: ZulipRoster | null = null
    for (let delay = ZULIP_RETRY_MIN_MS; !roster && !signal.aborted;) {
      try {
        roster = await loadZulipRoster(login, credential, this.deps.runtime.bots.list(), signal)
      } catch (error) {
        console.warn('[zulip] could not read the bot users; trying again', error)
        await zulipBackoff(delay, signal)
        delay = Math.min(delay * 2, ZULIP_RETRY_MAX_MS)
      }
    }
    if (!roster || signal.aborted) {
      return
    }
    const ready = roster
    this.roster = ready
    console.log(`[zulip] ${ready.users.size} bots on ${credential.realm}`)
    this.watchSeam()
    const handled = await ZulipHandledMessages.load(
      join(dirname(this.deps.credentialPath), ZULIP_HANDLED_FILE),
      credential.realm,
      ready.users.size
    )
    if (signal.aborted) {
      return
    }
    for (const user of ready.users.values()) {
      const take = (message: ZulipMessage, flags: string[], missed?: { followUps: boolean }) =>
        handled
          .take(user.userId, message.id, () =>
            wakeOnZulipMessage(
              this.deps.runtime,
              ready,
              user,
              message,
              flags,
              (place, text) => this.send(user, place, text),
              missed
            )
          )
          .catch((error: unknown) => console.warn('[zulip] could not deliver a message', error))
      void listenToZulipQueue(
        user,
        signal,
        (message, flags) => void take(message, flags),
        () => void this.catchUp(user, handled, signal, take)
      )
    }
  }

  /** What was sent while this bot had no queue, taken oldest first, as its queue would have. */
  private async catchUp(
    user: ZulipBotUser,
    handled: ZulipHandledMessages,
    signal: AbortSignal,
    take: (message: ZulipMessage, flags: string[], missed: { followUps: boolean }) => Promise<void>
  ): Promise<void> {
    for (let delay = ZULIP_RETRY_MIN_MS; !signal.aborted;) {
      try {
        const { newest, missed } = await missedZulipMessages(user, handled.since, signal)
        for (const { message, flags } of missed) {
          await take(message, flags, { followUps: handled.since !== null })
        }
        handled.caughtUp(newest)
        return
      } catch (error) {
        if (signal.aborted) {
          return
        }
        console.warn(`[zulip] could not read what ${user.fullName} missed; trying again`, error)
        await zulipBackoff(delay, signal)
        delay = Math.min(delay * 2, ZULIP_RETRY_MAX_MS)
      }
    }
  }

  /** The seam's turn ends post the final message back; the seam can come later or be replaced. */
  private watchSeam(): void {
    const seam = this.deps.runtime.getExternalConversationSeam()
    if (!this.login || !seam || this.watched?.seam === seam) {
      return
    }
    this.watched?.release()
    try {
      const release = seam.watch(runtimeConversationHost(this.deps.runtime), (event) => {
        if (event.kind !== 'turn-ended' || event.conversation.source !== 'zulip') {
          return
        }
        const externalId = event.conversation.externalId
        // A turn that already answered with `orca bot reply` posts nothing more.
        const answered = event.turnId !== null && this.answered.get(externalId) === event.turnId
        this.answered.delete(externalId)
        const words =
          event.lastAssistantMessage && !isQuietBotResult(event.lastAssistantMessage)
            ? answered
              ? null
              : event.lastAssistantMessage
            : event.failure
              ? `I couldn't finish that (${event.failure.category.replaceAll('_', ' ')}).`
              : null
        if (words) {
          this.post(externalId, words).catch((error: unknown) =>
            console.warn('[zulip] could not post a turn end', error)
          )
        }
      })
      this.watched = { seam, release }
    } catch (error) {
      console.warn('[zulip] connectors are off; no replies until they are on', error)
    }
  }

  private userOf(botId: string): ZulipBotUser {
    const user = this.roster?.users.get(botId)
    if (!user) {
      throw new ZulipRefusal(
        'zulip_not_provisioned',
        'This bot has no Zulip user yet: run `orca zulip provision`, then try again.'
      )
    }
    return user
  }

  private async withFiles(user: ZulipBotUser, text: string, files: readonly ZulipFile[]) {
    const links = await Promise.all(
      files.map(async (file) => `[${file.name}](${await user.api.upload(file.name, file.bytes)})`)
    )
    return [text, ...links].filter(Boolean).join('\n')
  }

  private async send(
    user: ZulipBotUser,
    place: ZulipPlace | { channel: string; topic: string },
    text: string
  ) {
    for (const content of messageParts(text)) {
      await user.api.call(
        'POST',
        '/messages',
        'channel' in place
          ? { type: 'stream', to: place.channel, topic: place.topic, content }
          : place.kind === 'topic'
            ? { type: 'stream', to: place.streamId, topic: place.topic, content }
            : { type: 'direct', to: place.userIds, content }
      )
    }
  }

  /** A conversation's post, as the bot it is keyed to. */
  async post(externalId: string, text: string, files: readonly ZulipFile[] = []): Promise<void> {
    const parsed = parseZulipExternalId(externalId)
    const user = parsed && this.roster?.ofUserId(parsed.botUserId)
    if (!parsed || !user) {
      throw new ZulipRefusal('connector_not_connected', "This host can't post as that Zulip bot.")
    }
    await this.send(user, parsed.place, await this.withFiles(user, text, files))
  }

  /** `orca bot reply`: into the conversation that woke the bot's run, as that bot only. */
  async reply(
    botId: string,
    target: { externalId: string; turnId: number | null },
    text: string,
    files: readonly ZulipFile[] = []
  ): Promise<void> {
    if (parseZulipExternalId(target.externalId)?.botUserId !== this.userOf(botId).userId) {
      throw new ZulipRefusal('connector_refused', 'That conversation is another bot’s.')
    }
    if (target.turnId !== null) {
      this.answered.set(target.externalId, target.turnId)
    }
    await this.post(target.externalId, text, files)
  }

  /** `orca bot reply --react`: an emoji, by Zulip name, on the message that woke the run. */
  async react(botId: string, messageRef: string, emoji: string): Promise<void> {
    const id = /^zulip:(\d+)$/.exec(messageRef)?.[1]
    if (!id) {
      throw new ZulipRefusal('no_waking_message', 'No Zulip message woke this run.')
    }
    await this.userOf(botId).api.call('POST', `/messages/${id}/reactions`, {
      emoji_name: emoji.replace(/^:|:$/g, '')
    })
  }

  /** `orca zulip post`: a channel's topic, as the bot. */
  async postToChannel(
    botId: string,
    channel: string,
    topic: string,
    text: string,
    files: readonly ZulipFile[] = []
  ): Promise<void> {
    const user = this.userOf(botId)
    await this.send(
      user,
      { channel: channel.replace(/^#/, ''), topic },
      await this.withFiles(user, text, files)
    )
  }

  /** `orca zulip call-link`: a new room on the realm's call server, as Zulip's call button makes. */
  async callLink(): Promise<string> {
    const admin = this.login?.admin
    if (!admin) {
      throw new ZulipRefusal('connector_not_connected', "This Orca isn't connected to Zulip.")
    }
    // Zulip names its call server only in a client's initial state; the queue it opens is dropped.
    const state = await admin.call<{
      queue_id?: string
      realm_jitsi_server_url?: string | null
      server_jitsi_server_url?: string | null
    }>('POST', '/register', { fetch_event_types: JSON.stringify(['realm']) })
    if (state.queue_id) {
      void admin.call('DELETE', '/events', { queue_id: state.queue_id }).catch(() => {})
    }
    const server = state.realm_jitsi_server_url ?? state.server_jitsi_server_url
    if (!server) {
      throw new ZulipRefusal('connector_refused', 'This Zulip has no call server set up.')
    }
    return `${server.replace(/\/+$/, '')}/orca-${randomBytes(6).toString('hex')}`
  }

  /** `orca zulip provision`: every Orca bot as a Zulip bot user, then its queues. */
  async provision(): Promise<ZulipProvisioned[]> {
    const login = this.login
    if (!login) {
      throw new ZulipRefusal(
        'connector_not_connected',
        `No Zulip credential at ${this.deps.credentialPath}, or Zulip is unreachable.`
      )
    }
    const { runtime } = this.deps
    // An uploaded picture, else the drawn mascot Slack shows.
    const made = await provisionZulipBots(
      login.admin,
      runtime.bots.list(),
      async (bot) =>
        (await runtime.bots.readAvatarImage(bot.id)) ??
        (await runtime.bots.slackIcons.read(bot.id))?.png ??
        null
    )
    // The new users' queues start as a credential change would start them.
    this.credentialText = null
    await this.check()
    return made
  }
}

let current: ZulipConnector | null = null

/** This host's Zulip connector, for the RPC methods. */
export function zulipConnector(): ZulipConnector | null {
  return current
}

export function installZulipConnector(deps: {
  runtime: OrcaRuntimeService
  credentialPath: string
}): () => void {
  const connector = new ZulipConnector(deps)
  current = connector
  connector.start()
  return () => {
    connector.stop()
    if (current === connector) {
      current = null
    }
  }
}
