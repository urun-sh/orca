// Getting a bot onto a call: ask a chat of the bot to run the urun-live bridge, wait for the bridge to
// join and its live session to start, and restart an idle agent once when its extension fails the start.
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceBridges } from './voice-bridge'
import { holdCallHost } from './voice-call-hosts'

/** How long a chat gets to hand its agent the bridge command: a cold agent takes up to ~42 s to its
 *  first reply, so the 30 s token TTL failed calls a new chat would have taken. */
export const VOICE_TAKE_CALL_MS = 90_000

export type VoiceDialDeps = {
  bridges: VoiceBridges
  /** Asks a chat of the bot to run `/urun-live bridge <url> <by>`, or with `meeting`,
   *  `/urun-live join <meeting.url> --relay <url> --name <meeting.name>`: `chat` (a session id) when
   *  the call was asked for from one, else the Home Chat. Resolves with the session id of the chat
   *  that took it once its agent has the command, rejects when the chat refuses or `signal` aborts
   *  (the call gave up on the chat). */
  startBridge: (
    botId: string,
    url: string,
    by: string,
    signal: AbortSignal,
    chat?: string,
    meeting?: MeetingJoin
  ) => Promise<string>
  /** Types `/computer on|off` into the chat running the call; rejects when the chat refuses. */
  setComputer: (botId: string, sessionId: string, on: boolean) => Promise<void>
  /** Stops the agent of the chat that took the bridge unless it is mid-turn, so the next bridge
   *  command starts one with the extensions on disk now; false when it was left running. */
  restartAgent: (sessionId: string) => Promise<boolean>
}

/** A bot's chats as the bridge command needs them. */
export type BridgeChat = {
  /** Whether the bot's Home Chat is mid-turn. */
  busy: () => boolean
  /** The bot's Home Chat, when it has one. */
  homeChat: () => string | undefined
  /** Hands `text` to the urun-live extension of chat `sessionId`'s running agent, past its turn and
   *  its queue; false when that agent cannot take it so (none running, an extension without the door). */
  handDirect: (sessionId: string, text: string, signal: AbortSignal) => Promise<boolean>
  /** Starts a chat of the bot's own whose first prompt is `text`. */
  startOwnChat: (text: string) => Promise<{ sessionId: string; clientMessageId: string }>
  /** Sends `text` to the Home Chat. */
  send: (text: string, delivery: 'queue') => Promise<{ sessionId: string; clientMessageId: string }>
  /** Sends `text` to the bot's chat `sessionId`. */
  sendToSession: (
    sessionId: string,
    text: string,
    delivery: 'queue'
  ) => Promise<{ sessionId: string; clientMessageId: string }>
  /** Resolves once the chat's host has handed the send to its agent; rejects when `signal` aborts
   *  or the send cannot get there. */
  agentHasIt: (sessionId: string, clientMessageId: string, signal: AbortSignal) => Promise<void>
  /** Takes the send back out of the chat's queue; a send already handed over stays. */
  withdraw: (sessionId: string, clientMessageId: string) => Promise<void>
}

/** Has one of the bot's chats run `command`, and resolves with that chat once its agent has it.
 *  A call asked for from a chat runs in that chat, mid-turn or not, so it has that chat's context
 *  and the chat can drive it (item 3888: a thread's call ran in the Home Chat). Otherwise an idle
 *  Home Chat takes it. The chat's running agent gets it straight through its urun-live door when it
 *  has one: a prompt waits for the turn the chat is in and its host's queue, and the call gave up
 *  first (item 4471: a thread's `orca bot join` queued behind the turn that ran it). Without a door
 *  the chat takes it as a new prompt, never a steer: a steer the host accepted as a turn ended
 *  stayed with the host until the chat's next send (item 3888, 06:43:33Z to 06:57:03Z). A busy
 *  Home Chat would run it only after its turn, so the call starts a chat of its own. When the wait
 *  fails (`signal` aborted: the call gave up), the command is taken back: run later, its token is
 *  dead. */
export async function startBridgeCommand(
  chat: BridgeChat,
  command: string,
  signal: AbortSignal,
  askedFrom?: string
): Promise<string> {
  const target = askedFrom ?? (chat.busy() ? undefined : chat.homeChat())
  if (target !== undefined && (await chat.handDirect(target, command, signal))) {
    return target
  }
  const sent =
    askedFrom !== undefined
      ? await chat.sendToSession(askedFrom, command, 'queue')
      : chat.busy()
        ? await chat.startOwnChat(command)
        : await chat.send(command, 'queue')
  try {
    await chat.agentHasIt(sent.sessionId, sent.clientMessageId, signal)
  } catch (error) {
    await chat.withdraw(sent.sessionId, sent.clientMessageId)
    throw error
  }
  return sent.sessionId
}

/** Whoever waits for the bot: a caller's socket, or a warm call no one has picked up yet. */
export type VoiceDialer = {
  status: (text: string) => void
  /** The bridge's frames until the live session starts (its statuses and that first frame). */
  forward: (data: RawData, isBinary: boolean) => void
  gone: () => boolean
  /** Calls `listener` once the dialer leaves; returns the unsubscribe. */
  onGone: (listener: () => void) => () => void
}

export type VoiceDialResult = { peer: WebSocket } | { failed: string }

/** Whether the bridge started a live session: null once it does, else why not. */
function liveStarted(peer: WebSocket, dialer: VoiceDialer): Promise<string | null> {
  const { promise, resolve } = Promise.withResolvers<string | null>()
  const onMessage = (data: RawData, isBinary: boolean): void => {
    const frame = isBinary ? null : parseBridgeFrame(data)
    if (frame?.type === 'ended') {
      resolve(typeof frame.reason === 'string' ? frame.reason : 'the bot ended the call')
      return
    }
    dialer.forward(data, isBinary)
    if (frame?.type !== 'status') {
      resolve(null)
    }
  }
  const onPeerClose = (): void => resolve('the bot left the call before it started')
  peer.on('message', onMessage)
  peer.once('close', onPeerClose)
  // `stop` first: a meeting room on the other end leaves the meeting, rather than staying in it.
  const off = dialer.onGone(() => {
    if (peer.readyState === peer.OPEN) {
      peer.send(JSON.stringify({ type: 'stop' }))
    }
    peer.close(1000)
  })
  return promise.finally(() => {
    peer.off('message', onMessage)
    peer.off('close', onPeerClose)
    off()
  })
}

/** The caller's socket as a dialer: statuses and the bridge's first frames go straight to it. */
export function socketDialer(ws: WebSocket): VoiceDialer {
  return {
    status: (text) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(JSON.stringify({ type: 'status', text }))
      }
    },
    forward: (data, isBinary) => {
      if (ws.readyState === ws.OPEN) {
        ws.send(data, { binary: isBinary })
      }
    },
    gone: () => ws.readyState !== ws.OPEN,
    onGone: (listener) => {
      ws.once('close', listener)
      return () => ws.off('close', listener)
    }
  }
}

/** Calls `set` each time the bot's `share` frames flip `computer`, and with false when the bot leg
 *  closes while it was on (the caller hanging up closes it too). */
function watchComputer(peer: WebSocket, set: (on: boolean) => void): void {
  let on = false
  peer.on('message', (data, isBinary) => {
    if (isBinary) {
      return
    }
    let frame: { type?: unknown; computer?: unknown } | null = null
    try {
      frame = JSON.parse(String(data))
    } catch {
      return
    }
    if (frame?.type === 'share' && typeof frame.computer === 'boolean' && frame.computer !== on) {
      on = frame.computer
      set(on)
    }
  })
  peer.once('close', () => {
    if (on) {
      on = false
      set(false)
    }
  })
}

/** A meeting link urun-live joins under `name`. */
export type MeetingJoin = { url: string; name: string }

export async function dialBot(
  deps: VoiceDialDeps,
  call: {
    bot: { id: string; name: string }
    by: string
    port: number
    label: string
    /** The chat the call was asked for from, which runs it. */
    chat?: string
    /** A meeting for urun-live to join, relaying the call's text frames back on the bridge. */
    meeting?: MeetingJoin
  },
  dialer: VoiceDialer
): Promise<VoiceDialResult> {
  const { bot, by, port, label, chat, meeting } = call
  // A failure after the chat took the command names that chat, whose agent a retry restarts.
  type Joined = { peer: WebSocket } | { failed: string; host?: string }
  const join = async (): Promise<Joined> => {
    const bridge = deps.bridges.mint()
    const off = dialer.onGone(bridge.cancel)
    let host: string
    // The chat gets 90 s to hand its agent the command; past that the caller calls again instead of
    // waiting behind it (item 3888: twelve minutes behind a send the host held).
    const taking = new AbortController()
    const offTaking = dialer.onGone(() => taking.abort())
    const budget = setTimeout(() => taking.abort(), VOICE_TAKE_CALL_MS)
    budget.unref?.()
    const gaveUp = Promise.withResolvers<never>()
    taking.signal.addEventListener(
      'abort',
      () => gaveUp.reject(new Error(`${bot.name} did not take the call within 90 s; call again`)),
      { once: true }
    )
    try {
      const url = `ws://127.0.0.1:${port}/voice/bridge/${bridge.token}`
      host = await Promise.race([
        deps.startBridge(bot.id, url, by, taking.signal, chat, meeting),
        gaveUp.promise
      ])
    } catch (error) {
      bridge.cancel()
      off()
      return { failed: error instanceof Error ? error.message : String(error) }
    } finally {
      clearTimeout(budget)
      offTaking()
    }
    // The 30 s start now: until the chat handed its agent the command, it may wait behind a turn.
    bridge.arm()
    dialer.status(`waiting for ${bot.name} to join`)
    const peer = await bridge.paired
    off()
    if (!peer) {
      return { failed: `${bot.name} did not join the call within 30 s`, host }
    }
    holdCallHost(host, peer)
    watchComputer(peer, (on) => {
      deps.setComputer(bot.id, host, on).catch((error: unknown) => {
        const state = on ? 'on' : 'off'
        console.warn(`[voice] ${label}: could not turn computer use ${state}: ${String(error)}`)
      })
    })
    const failed = await liveStarted(peer, dialer)
    // A meeting's refusal or lobby timeout is its answer: a restarted agent would knock again.
    return failed === null ? { peer } : { failed, host: meeting ? undefined : host }
  }
  dialer.status(`calling ${bot.name}…`)
  let joined = await join()
  // An agent launched before urun-live changed runs the old extension; a fresh one loads the new.
  if ('failed' in joined && joined.host !== undefined && !dialer.gone()) {
    if (!(await deps.restartAgent(joined.host))) {
      return { failed: `${joined.failed}; ${bot.name} is mid-turn, so its agent was not restarted` }
    }
    console.warn(`[voice] ${label}: ${joined.failed}; restarted the agent`)
    dialer.status(`restarted ${bot.name}'s agent; calling again…`)
    joined = await join()
  }
  return 'failed' in joined ? { failed: joined.failed } : joined
}
