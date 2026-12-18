// A bot in a Google Meet: one headless Chromium joins the meeting, then the bot is dialed like any
// voice call (voice-dial.ts) and the meeting page stands in for the caller's page. The meeting's
// audio is the call's mic; the bot's voice is the page's microphone.
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from '../voice/voice-call-liveness'
import { postCallTranscript, type VoiceTranscriptThread } from '../voice/voice-call-transcript'
import type { VoiceDialer, VoiceDialResult } from '../voice/voice-dial'
import { joinGoogleMeet, leaveGoogleMeet, meetGone } from './gmeet-join'
import { meetBrowserLauncher, MeetChromium, MeetTab } from './meet-chromium'
import {
  MEET_EARS_BINDING,
  MEET_FLUSH,
  MEET_PAGE_MEDIA_SCRIPT,
  MEET_SPEAK,
  MEET_STATS
} from './meet-page-media'
import { processTreeRssMib } from './process-tree-rss'

const DEFAULT_MAX_CALLS = 1
const WATCH_MS = 5_000
// The voice the bot heard last within this long before the caller's words is a reply being cut.
const BARGE_IN_WINDOW_MS = 10_000
export const MEET_BY = 'Google Meet'

export function meetMaxCalls(): number {
  const value = Number(process.env.ORCA_MEET_MAX_CALLS)
  return Number.isInteger(value) && value >= 0 ? value : DEFAULT_MAX_CALLS
}

export type MeetJoin = {
  bot: { id: string; name: string }
  url: string
  /** Dials the bot into a call whose other end is `dialer`, as a voice link's call does. */
  dial: (dialer: VoiceDialer) => Promise<VoiceDialResult>
  /** Where the person who asked hears how the join went and the call's words. */
  thread?: VoiceTranscriptThread
}

type MeetState = 'launching' | 'joining' | 'dialing' | 'live' | 'leaving' | 'ended'

export class MeetCall {
  state: MeetState = 'launching'
  readonly startedAt = Date.now()
  #browser: MeetChromium | null = null
  #tab: MeetTab | null = null
  #peer: WebSocket | null = null
  readonly #abort = new AbortController()
  readonly #goneListeners = new Set<() => void>()
  #lastBotAudioAt = 0
  #ended = Promise.withResolvers<void>()
  readonly label: string

  constructor(
    private readonly join: MeetJoin,
    private readonly onEnd: () => void
  ) {
    this.label = `meeting ${join.url} for ${join.bot.name}`
  }

  get ended(): Promise<void> {
    return this.#ended.promise
  }

  async run(): Promise<void> {
    try {
      await this.#run()
    } catch (error) {
      this.#say(
        `I couldn't stay in the meeting: ${error instanceof Error ? error.message : String(error)}`
      )
      console.warn(`[meet] ${this.label} failed`, error)
    } finally {
      await this.#cleanup()
    }
  }

  /** Hangs up: leaves the meeting, ends the bot's call and closes the browser. */
  leave(reason: string): void {
    if (this.state === 'leaving' || this.state === 'ended') {
      return
    }
    console.warn(`[meet] ${this.label}: leaving (${reason})`)
    this.state = 'leaving'
    this.#abort.abort()
    void this.#cleanup()
  }

  async #run(): Promise<void> {
    const launcher = meetBrowserLauncher()
    if (!launcher) {
      throw new Error(
        'no meeting browser on this host (set ORCA_MEET_BROWSER_COMMAND or ORCA_MEET_CHROMIUM)'
      )
    }
    const browser = await MeetChromium.launch(launcher)
    this.#browser = browser
    if (this.#abort.signal.aborted) {
      return
    }
    void browser.exited.then(() => this.leave('the meeting browser exited'))
    const tab = await MeetTab.open(browser)
    this.#tab = tab
    const { userAgent } = await browser.send<{ userAgent: string }>('Browser.getVersion')
    await tab.send('Emulation.setUserAgentOverride', {
      userAgent: userAgent.replace('HeadlessChrome', 'Chrome'),
      acceptLanguage: 'en-US'
    })
    await tab.send('Page.enable')
    await tab.send('Runtime.enable')
    await tab.send('Runtime.addBinding', { name: MEET_EARS_BINDING })
    await tab.send('Page.addScriptToEvaluateOnNewDocument', { source: MEET_PAGE_MEDIA_SCRIPT })
    tab.on('Runtime.bindingCalled', (params) => {
      const peer = this.#peer
      if (params.name === MEET_EARS_BINDING && peer?.readyState === peer?.OPEN) {
        peer?.send(Buffer.from(String(params.payload), 'base64'))
      }
    })

    this.state = 'joining'
    const joined = await joinGoogleMeet(
      tab,
      this.join.url,
      this.join.bot.name,
      (text) => this.#say(text),
      this.#abort.signal
    )
    if (joined.outcome !== 'admitted') {
      if (!this.#abort.signal.aborted) {
        this.#say(`I didn't get into the meeting (${joined.outcome}): ${joined.detail}`)
      }
      console.warn(`[meet] ${this.label}: ${joined.outcome}: ${joined.detail}`)
      return
    }
    console.warn(`[meet] ${this.label}: admitted after ${joined.ms} ms`)

    this.state = 'dialing'
    const dialed = await this.join.dial(this.#dialer())
    if ('failed' in dialed) {
      this.#say(`I'm in the meeting but my voice didn't start: ${dialed.failed}`)
      console.warn(`[meet] ${this.label}: dial failed: ${dialed.failed}`)
      return
    }
    if (this.#abort.signal.aborted) {
      dialed.peer.close(1000)
      return
    }
    this.#attach(dialed.peer)
    this.state = 'live'
    console.warn(`[meet] ${this.label}: live ${Date.now() - this.startedAt} ms after the ask`)
    this.#say("I'm in the meeting and listening. Tell me to leave here or in the call.")
    if (this.join.thread) {
      postCallTranscript(
        dialed.peer,
        { label: this.label, botName: this.join.bot.name, caller: 'Meeting' },
        this.join.thread
      )
    }
    await this.#watch(tab, browser)
  }

  #dialer(): VoiceDialer {
    return {
      status: (text) => console.warn(`[meet] ${this.label}: ${text}`),
      // The bridge's first frames (its statuses, then ready) carry nothing the meeting needs.
      forward: () => {},
      gone: () => this.#abort.signal.aborted,
      onGone: (listener) => {
        this.#goneListeners.add(listener)
        return () => this.#goneListeners.delete(listener)
      }
    }
  }

  #attach(peer: WebSocket): void {
    this.#peer = peer
    peer.on('error', () => peer.terminate())
    peer.on('message', (data: RawData, isBinary: boolean) => {
      if (isBinary) {
        this.#speak(
          Buffer.isBuffer(data)
            ? data
            : Buffer.concat(Array.isArray(data) ? data : [Buffer.from(data)])
        )
        return
      }
      const frame = parseBridgeFrame(data)
      if (frame?.type === 'transcript' && frame.who === 'you') {
        if (Date.now() - this.#lastBotAudioAt < BARGE_IN_WINDOW_MS) {
          this.#lastBotAudioAt = 0
          void this.#tab
            ?.evaluate<number>(`window.${MEET_FLUSH}()`)
            .then((ms) => ms > 0 && console.warn(`[meet] ${this.label}: barge-in cut ${ms} ms`))
            .catch(() => {})
        }
      } else if (frame?.type === 'ended') {
        this.leave(`the bot ended the call: ${String(frame.reason ?? '')}`)
      }
    })
    peer.once('close', () => this.leave("the bot's call closed"))
  }

  #speak(pcm: Buffer): void {
    if (pcm.length === 0) {
      return
    }
    this.#lastBotAudioAt = Date.now()
    void this.#tab
      ?.evaluate(`window.${MEET_SPEAK}(${JSON.stringify(pcm.toString('base64'))})`)
      .catch(() => {})
  }

  async #watch(tab: MeetTab, browser: MeetChromium): Promise<void> {
    let measured = false
    while (this.state === 'live') {
      const { promise, resolve } = Promise.withResolvers<void>()
      const timer = setTimeout(resolve, WATCH_MS)
      const onAbort = (): void => resolve()
      this.#abort.signal.addEventListener('abort', onAbort, { once: true })
      await promise
      clearTimeout(timer)
      this.#abort.signal.removeEventListener('abort', onAbort)
      if (this.state !== 'live') {
        return
      }
      const gone = await meetGone(tab)
      if (gone) {
        this.leave(gone)
        return
      }
      if (!measured && Date.now() - this.startedAt > 30_000 && browser.pid) {
        measured = true
        const stats = await tab.evaluate<unknown>(`window.${MEET_STATS}()`).catch(() => null)
        const rss = await processTreeRssMib(browser.pid)
        // A remote browser's launcher logs Chromium's RSS itself; this is then the launcher's.
        console.warn(
          `[meet] ${this.label}: browser process tree RSS ${rss} MiB; page ${JSON.stringify(stats)}`
        )
      }
    }
  }

  #say(text: string): void {
    console.warn(`[meet] ${this.label}: ${text}`)
    void this.join.thread?.post(text).catch((error: unknown) => {
      console.warn(`[meet] ${this.label}: could not post to the thread: ${String(error)}`)
    })
  }

  #cleaning: Promise<void> | null = null

  #cleanup(): Promise<void> {
    this.#cleaning ??= (async () => {
      this.#abort.abort()
      for (const listener of this.#goneListeners) {
        listener()
      }
      const peer = this.#peer
      if (peer && peer.readyState === peer.OPEN) {
        peer.close(1000)
      }
      if (this.#tab && this.state !== 'ended') {
        await leaveGoogleMeet(this.#tab).catch(() => {})
      }
      await this.#browser?.close().catch(() => {})
      this.state = 'ended'
      this.onEnd()
      this.#ended.resolve()
      console.warn(
        `[meet] ${this.label}: ended after ${Math.round((Date.now() - this.startedAt) / 1000)} s`
      )
    })()
    return this.#cleaning
  }
}

/** The meetings this host's bots are in: one per bot, at most `meetMaxCalls()` at once. */
export class MeetCalls {
  readonly #calls = new Map<string, MeetCall>()

  /** Starts joining; throws with the reason when this host cannot take the meeting now. */
  join(join: MeetJoin): MeetCall {
    const current = this.#calls.get(join.bot.id)
    if (current) {
      throw new Error(`${join.bot.name} is already in a meeting (${current.state}); leave it first`)
    }
    const max = meetMaxCalls()
    if (this.#calls.size >= max) {
      throw new Error(
        `this host runs at most ${max} meeting${max === 1 ? '' : 's'} at once and is full; try again after one ends`
      )
    }
    const call = new MeetCall(join, () => {
      if (this.#calls.get(join.bot.id) === call) {
        this.#calls.delete(join.bot.id)
      }
    })
    this.#calls.set(join.bot.id, call)
    void call.run()
    return call
  }

  /** Hangs up the bot's meeting; null when it is in none. */
  leave(botId: string): MeetCall | null {
    const call = this.#calls.get(botId) ?? null
    call?.leave('asked to leave')
    return call
  }

  closeAll(): void {
    for (const call of this.#calls.values()) {
      call.leave('this host is shutting down')
    }
  }
}
