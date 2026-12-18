// Joining and leaving a Google Meet as a guest. Ported from urun-sh/examples
// qwen-live/meeting/backend/meeting_runtime/drivers/gmeet.py (3d7df62e), itself a port of Vexa's
// Apache-2.0 gmeet_join bricks: ordered selector lists (first visible wins) and typed outcomes.
import type { MeetTab } from './meet-chromium'

export type MeetJoinOutcome =
  | { outcome: 'admitted'; ms: number }
  | { outcome: 'host_denied' | 'lobby_timeout' | 'ended' | 'join_failure'; detail: string }

const NAME_INPUT = [
  'input[type="text"][aria-label="Your name"]',
  'input[jsname][type="text"]',
  'input[type="text"]:not([aria-hidden="true"])',
  'input[placeholder*="name" i]'
]
const JOIN_BUTTON_TEXT = ['Ask to join', 'Join now', 'Join anyway', 'Join']
const CAMERA_ON = ['[aria-label*="Turn off camera"]']
const MIC_OFF = ['[aria-label*="Turn on microphone"]']
const LEAVE_BUTTON = ['button[aria-label="Leave call"]', 'button[aria-label*="Leave call"]']
const BLOCKED = [
  "you can't join this video call",
  'you cannot join this video call',
  'check your meeting code',
  'invalid video call name',
  'this meeting link is invalid',
  'sign in to join',
  'you need permission to join'
]
const DENIED = [
  'denied your request',
  'your request to join was denied',
  'you were denied',
  "weren't allowed to join",
  'not allowed to join',
  'someone in the call denied',
  'no one responded to your request'
]
const ENDED = [
  'you left the meeting',
  'you have been removed',
  "you've been removed",
  'the call has ended',
  'meeting has ended',
  'call ended'
]

const LOBBY_TIMEOUT_MS = 60_000
const ADMISSION_TIMEOUT_MS = 5 * 60_000
const POLL_MS = 1_000

/** A page expression: the first visible element any of `selectors` matches, list order first. */
function firstVisible(selectors: readonly string[]): string {
  return `(() => {
    for (const sel of ${JSON.stringify(selectors)}) {
      for (const el of document.querySelectorAll(sel)) {
        const r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && el.getAttribute('aria-disabled') !== 'true') return el;
      }
    }
    return null;
  })()`
}

/** A page expression: the first visible button whose own text is one of `labels`, list order first. */
function buttonByText(labels: readonly string[]): string {
  return `(() => {
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const buttons = [...document.querySelectorAll('button, [role="button"]')].filter((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && el.getAttribute('aria-disabled') !== 'true';
    });
    for (const label of ${JSON.stringify(labels.map((label) => label.toLowerCase()))}) {
      const hit = buttons.find((el) => norm(el.innerText) === label);
      if (hit) return hit;
    }
    return null;
  })()`
}

async function bodyText(tab: MeetTab): Promise<string> {
  return tab
    .evaluate<string>(
      "(document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').toLowerCase()"
    )
    .catch(() => '')
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  setTimeout(resolve, ms)
  return promise
}

const found = (text: string, phrases: readonly string[]): string | undefined =>
  phrases.find((phrase) => text.includes(phrase))

/** Opens `url` and asks to join as `name`, with the camera off and the microphone on, then waits
 *  for the host's answer. `onStatus` hears each step for the person who asked. */
export async function joinGoogleMeet(
  tab: MeetTab,
  url: string,
  name: string,
  onStatus: (text: string) => void,
  signal: AbortSignal
): Promise<MeetJoinOutcome> {
  const started = Date.now()
  const target = new URL(url)
  target.searchParams.set('hl', 'en')
  await tab.send('Page.navigate', { url: target.toString() })

  let named = false
  while (!named) {
    if (signal.aborted) {
      return { outcome: 'join_failure', detail: 'cancelled' }
    }
    const text = await bodyText(tab)
    const blocked = found(text, BLOCKED)
    if (blocked) {
      // Shown at once to a guest the meeting's access settings keep out; no knock reaches the host.
      const why = blocked.includes('join this video call')
        ? '; it lets no guests without a Google account knock, and its host can set Meeting access to Open'
        : ''
      return { outcome: 'join_failure', detail: `Meet says "${blocked}"${why}` }
    }
    if (await tab.click(firstVisible(NAME_INPUT))) {
      await tab.evaluate(
        `(() => { const el = ${firstVisible(NAME_INPUT)}; if (el) el.select(); })()`
      )
      await tab.typeText(name)
      named = true
    } else if (await tab.evaluate<boolean>(`!!${buttonByText(JOIN_BUTTON_TEXT)}`)) {
      // A lobby with no name field: this browser is already known to Meet.
      named = true
    } else if (Date.now() - started > LOBBY_TIMEOUT_MS) {
      return { outcome: 'lobby_timeout', detail: 'the Meet lobby never showed a name field' }
    } else {
      await sleep(POLL_MS)
    }
  }

  await tab.click(firstVisible(CAMERA_ON))
  await tab.click(firstVisible(MIC_OFF))
  let asked = false
  while (!asked) {
    asked = await tab.click(buttonByText(JOIN_BUTTON_TEXT))
    if (!asked) {
      if (Date.now() - started > LOBBY_TIMEOUT_MS) {
        return { outcome: 'lobby_timeout', detail: 'the Meet lobby never showed a join button' }
      }
      await sleep(POLL_MS)
    }
  }
  onStatus('asked to join; waiting for someone in the call to let me in')

  const askedAt = Date.now()
  while (Date.now() - askedAt < ADMISSION_TIMEOUT_MS) {
    if (signal.aborted) {
      return { outcome: 'join_failure', detail: 'cancelled' }
    }
    // Meet hides its toolbar until the pointer moves.
    await tab.moveMouse(640, 360 + (Math.random() > 0.5 ? 1 : -1)).catch(() => {})
    const text = await bodyText(tab)
    // Denial first: the waiting copy can outlive a denial in the page.
    const denied = found(text, DENIED)
    if (denied) {
      return { outcome: 'host_denied', detail: `Meet says "${denied}"` }
    }
    if (await tab.evaluate<boolean>(`!!${firstVisible(LEAVE_BUTTON)}`).catch(() => false)) {
      return { outcome: 'admitted', ms: Date.now() - started }
    }
    const ended = found(text, ENDED)
    if (ended) {
      return { outcome: 'ended', detail: `Meet says "${ended}"` }
    }
    await sleep(POLL_MS)
  }
  return {
    outcome: 'lobby_timeout',
    detail: `no one let me in within ${ADMISSION_TIMEOUT_MS / 60_000} minutes`
  }
}

/** Why the bot is no longer in the call, or null while it still is. */
export async function meetGone(tab: MeetTab): Promise<string | null> {
  const text = await bodyText(tab)
  const ended = found(text, ENDED)
  if (ended) {
    return `Meet says "${ended}"`
  }
  return null
}

export async function leaveGoogleMeet(tab: MeetTab): Promise<void> {
  await tab.moveMouse(640, 360).catch(() => {})
  await tab.click(firstVisible(LEAVE_BUTTON)).catch(() => false)
  await sleep(800)
  // Meet may ask whether to end the call for everyone; a guest just leaves.
  await tab.click(buttonByText(['Just leave the call', 'Leave call', 'Leave'])).catch(() => false)
}
