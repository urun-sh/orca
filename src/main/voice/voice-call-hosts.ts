// The chats whose agent runs a live call's bridge (urun-live in that agent's process): stopping the
// agent hangs up the call, so Orca keeps it, even with tools changed since it launched and through
// idle sweeps and admission evictions, until the bridge closes.

/** Bridges open per chat session. */
const bridges = new Map<string, number>()

type Bridge = { once: (event: 'close', listener: () => void) => unknown }

/** `sessionId`'s agent runs `bridge` until it closes. */
export function holdCallHost(sessionId: string, bridge: Bridge): void {
  bridges.set(sessionId, (bridges.get(sessionId) ?? 0) + 1)
  bridge.once('close', () => {
    const left = (bridges.get(sessionId) ?? 1) - 1
    if (left > 0) {
      bridges.set(sessionId, left)
    } else {
      bridges.delete(sessionId)
    }
  })
}

/** Whether `sessionId`'s agent runs a call's bridge now. */
export function hostsLiveCall(sessionId: string): boolean {
  return bridges.has(sessionId)
}
