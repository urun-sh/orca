// Getting a bot onto a call: ask its chat to run the urun-live bridge, wait for the bridge to join and
// its live session to start, and restart an idle agent once when its extension fails the start.
import type { RawData, WebSocket } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceBridges } from './voice-bridge'

export type VoiceDialDeps = {
  bridges: VoiceBridges
  /** Asks the bot's chat to turn computer use on and run `/urun-live bridge <url> <by>`; rejects
   *  when the chat refuses. */
  startBridge: (botId: string, url: string, by: string) => Promise<void>
  /** The bridge is over (it closed, or never joined): turns the chat's computer use back off. */
  endBridge: (botId: string) => Promise<void>
  /** Stops the bot chat's agent unless it is mid-turn, so the next bridge command starts one with
   *  the extensions on disk now; false when it was left running. */
  restartAgent: (botId: string) => Promise<boolean>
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
  const off = dialer.onGone(() => peer.close(1000))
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

export async function dialBot(
  deps: VoiceDialDeps,
  call: { bot: { id: string; name: string }; by: string; port: number; label: string },
  dialer: VoiceDialer
): Promise<VoiceDialResult> {
  const { bot, by, port, label } = call
  const join = async (): Promise<{ peer: WebSocket } | { failed: string; retry: boolean }> => {
    const bridge = deps.bridges.mint()
    const off = dialer.onGone(bridge.cancel)
    const ended = (): void => {
      deps.endBridge(bot.id).catch((error: unknown) => {
        console.warn(`[voice] ${label}: could not turn computer use off: ${String(error)}`)
      })
    }
    try {
      await deps.startBridge(bot.id, `ws://127.0.0.1:${port}/voice/bridge/${bridge.token}`, by)
    } catch (error) {
      bridge.cancel()
      off()
      ended()
      return { failed: error instanceof Error ? error.message : String(error), retry: false }
    }
    dialer.status(`waiting for ${bot.name} to join`)
    const peer = await bridge.paired
    off()
    if (!peer) {
      ended()
      return { failed: `${bot.name} did not join the call within 30 s`, retry: true }
    }
    peer.once('close', ended)
    const failed = await liveStarted(peer, dialer)
    return failed === null ? { peer } : { failed, retry: true }
  }
  dialer.status(`calling ${bot.name}…`)
  let joined = await join()
  // An agent launched before urun-live changed runs the old extension; a fresh one loads the new.
  if ('failed' in joined && joined.retry && !dialer.gone()) {
    if (!(await deps.restartAgent(bot.id))) {
      return { failed: `${joined.failed}; ${bot.name} is mid-turn, so its agent was not restarted` }
    }
    console.warn(`[voice] ${label}: ${joined.failed}; restarted the agent`)
    dialer.status(`restarted ${bot.name}'s agent; calling again…`)
    joined = await join()
  }
  return 'failed' in joined ? { failed: joined.failed } : joined
}
