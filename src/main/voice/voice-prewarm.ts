// Warm calls: a bot dialed before anyone picks up (POST /voice/prewarm), held up to 10 min, then
// attached once to the caller whose start frame names its warmId.
import { randomBytes } from 'node:crypto'
import type { RawData } from 'ws'
import { parseBridgeFrame } from './voice-call-liveness'
import type { VoiceDialer, VoiceDialResult } from './voice-dial'

export const VOICE_WARM_TTL_MS = 10 * 60_000
// Text frames (ready, statuses) kept for the caller; audio before pickup is dropped.
const HELD_FRAMES_MAX = 32

type Frame = { data: RawData; isBinary: boolean }

export type VoiceWarmClaim =
  | { warm: VoiceWarm }
  | { refused: 'this call link was already used' | 'this call link has expired' }

export class VoiceWarm {
  readonly id = randomBytes(24).toString('base64url')
  readonly expiresAt: number
  used = false
  #caller: VoiceDialer | null = null
  #held: Frame[] = []
  #cancelled = false
  #listeners = new Set<() => void>()
  #result: Promise<VoiceDialResult> | null = null

  constructor(
    readonly botId: string,
    readonly grant: string,
    now: number,
    onExpire: () => void,
    ttlMs = VOICE_WARM_TTL_MS
  ) {
    this.expiresAt = now + ttlMs
    // Unpicked, it ends; picked up, its id stays spent until then.
    const timer = setTimeout(() => {
      if (!this.#caller) {
        this.cancel()
      }
      onExpire()
    }, ttlMs)
    timer.unref?.()
  }

  /** Who the bot dials while no caller holds this warm: frames wait here for pickup. */
  readonly dialer: VoiceDialer = {
    status: (text) => this.#caller?.status(text),
    forward: (data, isBinary) => this.#deliver(data, isBinary),
    gone: () => this.#cancelled || (this.#caller?.gone() ?? false),
    onGone: (listener) => {
      this.#listeners.add(listener)
      return () => this.#listeners.delete(listener)
    }
  }

  #deliver(data: RawData, isBinary: boolean): void {
    if (this.#caller) {
      this.#caller.forward(data, isBinary)
    } else if (!isBinary && this.#held.length < HELD_FRAMES_MAX) {
      this.#held.push({ data, isBinary })
    }
  }

  // The bot leg's own end is not passed on: a warm that died is dialed again at pickup.
  readonly #onPeerFrame = (data: RawData, isBinary: boolean): void => {
    if (isBinary || parseBridgeFrame(data)?.type !== 'ended') {
      this.#deliver(data, isBinary)
    }
  }

  get dialing(): boolean {
    return this.#result !== null
  }

  /** Starts holding the dial's bot leg until pickup or expiry. */
  hold(result: Promise<VoiceDialResult>): void {
    this.#result = result.then((dialed) => {
      if ('peer' in dialed) {
        dialed.peer.on('message', this.#onPeerFrame)
        if (this.#cancelled) {
          dialed.peer.close(1000)
        } else {
          this.#listeners.add(() => dialed.peer.close(1000))
        }
      }
      return dialed
    })
  }

  /** Hands the bot leg to the caller, after the frames held for it; a dead warm says why. */
  async attach(caller: VoiceDialer): Promise<VoiceDialResult> {
    this.#caller = caller
    const off = caller.onGone(() => this.cancel())
    for (const frame of this.#held.splice(0)) {
      caller.forward(frame.data, frame.isBinary)
    }
    const dialed = (await this.#result) ?? { failed: 'this warm call never dialed' }
    off()
    if (!('peer' in dialed)) {
      return dialed
    }
    dialed.peer.off('message', this.#onPeerFrame)
    return dialed.peer.readyState === dialed.peer.OPEN
      ? dialed
      : { failed: 'the bot left the warm call before it was picked up' }
  }

  cancel(): void {
    if (this.#cancelled) {
      return
    }
    this.#cancelled = true
    for (const listener of this.#listeners) {
      listener()
    }
    this.#listeners.clear()
  }
}

/** Every warm call on this host. A call grant warms once; one bot holds one warm at a time, since
 *  its urun-live runs one live session. */
export class VoiceWarms {
  readonly #byId = new Map<string, VoiceWarm>()
  readonly #byGrant = new Map<string, VoiceWarm>()

  constructor(
    private readonly now: () => number = Date.now,
    private readonly ttlMs = VOICE_WARM_TTL_MS
  ) {}

  /** A new warm for `botId`, the one this call grant already made, or why not. */
  open(
    botId: string,
    grant: string,
    callGrant: boolean
  ): VoiceWarm | 'this call link was already used' {
    const earlier = this.#byGrant.get(grant)
    if (callGrant && earlier) {
      return earlier.used || earlier.dialer.gone() ? 'this call link was already used' : earlier
    }
    this.dropBot(botId)
    const warm: VoiceWarm = new VoiceWarm(
      botId,
      grant,
      this.now(),
      () => this.#forget(warm),
      this.ttlMs
    )
    this.#byId.set(warm.id, warm)
    this.#byGrant.set(grant, warm)
    return warm
  }

  /** The warm a start frame names, once, and only with the grant and bot it was made for. */
  claim(id: string, botId: string, grant: string): VoiceWarmClaim {
    const warm = this.#byId.get(id)
    if (!warm || warm.botId !== botId || warm.grant !== grant) {
      return { refused: 'this call link has expired' }
    }
    if (warm.used) {
      return { refused: 'this call link was already used' }
    }
    warm.used = true
    return { warm }
  }

  /** Ends a bot's unused warm, so a new call or warm can take its one live session. */
  dropBot(botId: string): void {
    for (const warm of this.#byId.values()) {
      if (warm.botId === botId && !warm.used) {
        warm.cancel()
      }
    }
  }

  #forget(warm: VoiceWarm): void {
    this.#byId.delete(warm.id)
    if (this.#byGrant.get(warm.grant) === warm) {
      this.#byGrant.delete(warm.grant)
    }
  }

  close(): void {
    for (const warm of this.#byId.values()) {
      warm.cancel()
    }
  }
}
