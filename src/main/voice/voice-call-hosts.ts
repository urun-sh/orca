// The chats whose agent runs a live call's bridge (urun-live in that agent's process): stopping the
// agent hangs up the call, so Orca keeps it, even with tools changed since it launched, until the
// bridge closes. The same fact says a chat is on a call: other agents' mail and automation runs
// stay out of it until the call ends.

type Hosted = { bridges: number; since: number }

/** Bridges open per chat session. */
const hosted = new Map<string, Hosted>()
const endListeners = new Set<(sessionId: string, since: number) => void>()

type Bridge = { once: (event: 'close', listener: () => void) => unknown }

/** `sessionId`'s agent runs `bridge` until it closes. */
export function holdCallHost(sessionId: string, bridge: Bridge): void {
  const entry = hosted.get(sessionId) ?? { bridges: 0, since: Date.now() }
  entry.bridges += 1
  hosted.set(sessionId, entry)
  bridge.once('close', () => {
    const current = hosted.get(sessionId)
    if (!current) {
      return
    }
    current.bridges -= 1
    if (current.bridges > 0) {
      return
    }
    hosted.delete(sessionId)
    for (const listener of endListeners) {
      try {
        listener(sessionId, current.since)
      } catch (error) {
        console.warn('[voice] a call-ended listener failed', sessionId, error)
      }
    }
  })
}

/** Whether `sessionId`'s agent runs a call's bridge now. */
export function hostsLiveCall(sessionId: string): boolean {
  return hosted.has(sessionId)
}

/** Calls `listener` with the chat's session id and when its call began, each time a chat's last
 *  bridge closes, after the chat stops hosting a call; returns the unsubscribe. */
export function onLiveCallEnd(listener: (sessionId: string, since: number) => void): () => void {
  endListeners.add(listener)
  return () => endListeners.delete(listener)
}
