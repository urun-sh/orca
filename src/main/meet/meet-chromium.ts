// One headless Chromium per meeting, driven over CDP on its own pipe (fds 3 and 4): no port to
// find or guard, and the browser dies with its pipe. ORCA_MEET_BROWSER_COMMAND names a launcher that
// runs Chromium elsewhere (a uRun sandbox) and carries the same pipe; it is started as
// `<command> -- <flags>` and picks its own binary.
import { spawnProcess } from '@orca/process-host'
import type { ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable, Writable } from 'node:stream'

const CHROMIUM_CANDIDATES = [
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome'
]
const COMMAND_TIMEOUT_MS = 30_000
export type MeetBrowserLauncher = { command: string; args: string[]; remote: boolean }

export function meetBrowserLauncher(): MeetBrowserLauncher | null {
  const command = process.env.ORCA_MEET_BROWSER_COMMAND
  if (command) {
    return { command, args: ['--'], remote: true }
  }
  const named = process.env.ORCA_MEET_CHROMIUM
  const local = named
    ? existsSync(named)
      ? named
      : null
    : CHROMIUM_CANDIDATES.find((path) => existsSync(path))
  return local ? { command: local, args: [], remote: false } : null
}

type Pending = { resolve: (value: unknown) => void; reject: (error: Error) => void }
type EventListener = (params: Record<string, unknown>, sessionId: string | undefined) => void

export class MeetChromium {
  #next = 1
  readonly #pending = new Map<number, Pending>()
  readonly #listeners = new Map<string, Set<EventListener>>()
  #buffer = ''
  #closed = false
  readonly #input: Writable
  readonly exited: Promise<void>

  private constructor(
    readonly child: ChildProcess,
    private readonly profile: string | null
  ) {
    const [input, output] = [child.stdio[3], child.stdio[4]]
    if (!(input instanceof Writable) || !(output instanceof Readable)) {
      throw new Error('Chromium was started without its CDP pipe')
    }
    this.#input = input
    output.setEncoding('utf8')
    output.on('data', (chunk: string) => this.#read(chunk))
    const exited = Promise.withResolvers<void>()
    child.once('exit', () => exited.resolve())
    this.exited = exited.promise
    void this.exited.then(() => this.#fail(new Error('Chromium exited')))
  }

  static async launch(launcher: MeetBrowserLauncher): Promise<MeetChromium> {
    // A remote browser's profile lives and dies with its sandbox.
    const profile = launcher.remote ? null : await mkdtemp(join(tmpdir(), 'orca-meet-'))
    const child = spawnProcess({
      program: launcher.command,
      args: [
        ...launcher.args,
        '--headless=new',
        '--remote-debugging-pipe',
        `--user-data-dir=${profile ?? '/tmp/orca-meet-profile'}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-dev-shm-usage',
        '--disable-gpu',
        '--disable-extensions',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
        // The page's mic and camera are ours (meet-page-media.ts); Chromium's fake devices only get
        // Meet past its permission and device checks.
        '--use-fake-ui-for-media-stream',
        '--use-fake-device-for-media-stream',
        '--autoplay-policy=no-user-gesture-required',
        '--window-size=1280,720',
        '--lang=en-US',
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        'about:blank'
      ],
      stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe']
    })
    const errors: string[] = []
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      // A launcher's own log (sandbox, RSS) is worth keeping; Chromium's is noise unless it fails.
      if (launcher.remote) {
        console.warn(`[meet] browser: ${chunk.trimEnd()}`)
      }
      errors.push(chunk)
      if (errors.length > 20) {
        errors.shift()
      }
    })
    const browser = new MeetChromium(child, profile)
    try {
      await browser.send('Browser.getVersion')
    } catch (error) {
      await browser.close()
      throw new Error(`Chromium did not start: ${String(error)} ${errors.join('').slice(-500)}`)
    }
    return browser
  }

  get pid(): number | undefined {
    return this.child.pid
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    sessionId?: string
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new Error('Chromium is closed'))
    }
    const id = this.#next++
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    const timer = setTimeout(() => {
      this.#pending.delete(id)
      reject(new Error(`${method} timed out`))
    }, COMMAND_TIMEOUT_MS)
    this.#pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer)
        // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: CDP answers are untyped JSON; each caller names the result shape of the method it sent.
        resolve(value as T)
      },
      reject: (error) => {
        clearTimeout(timer)
        reject(error)
      }
    })
    this.#input.write(
      `${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`
    )
    return promise
  }

  on(method: string, listener: EventListener): () => void {
    const set = this.#listeners.get(method) ?? new Set()
    set.add(listener)
    this.#listeners.set(method, set)
    return () => set.delete(listener)
  }

  async close(): Promise<void> {
    if (!this.#closed) {
      await this.send('Browser.close').catch(() => {})
    }
    // SIGTERM first: a launcher kills its sandbox on it, which SIGKILL would leave running.
    const terminator = setTimeout(() => this.child.kill('SIGTERM'), 3_000)
    const killer = setTimeout(() => this.child.kill('SIGKILL'), 10_000)
    if (this.child.exitCode === null && this.child.signalCode === null) {
      await this.exited
    }
    clearTimeout(terminator)
    clearTimeout(killer)
    if (this.profile) {
      await rm(this.profile, { recursive: true, force: true }).catch(() => {})
    }
  }

  #read(chunk: string): void {
    this.#buffer += chunk
    let end = this.#buffer.indexOf('\0')
    while (end !== -1) {
      const message = this.#buffer.slice(0, end)
      this.#buffer = this.#buffer.slice(end + 1)
      end = this.#buffer.indexOf('\0')
      let parsed: {
        id?: number
        method?: string
        params?: Record<string, unknown>
        result?: unknown
        error?: { message?: string }
        sessionId?: string
      }
      try {
        parsed = JSON.parse(message)
      } catch {
        continue
      }
      if (parsed.id !== undefined) {
        const pending = this.#pending.get(parsed.id)
        this.#pending.delete(parsed.id)
        if (parsed.error) {
          pending?.reject(new Error(parsed.error.message ?? 'CDP error'))
        } else {
          pending?.resolve(parsed.result ?? {})
        }
      } else if (parsed.method) {
        for (const listener of this.#listeners.get(parsed.method) ?? []) {
          listener(parsed.params ?? {}, parsed.sessionId)
        }
      }
    }
  }

  #fail(error: Error): void {
    this.#closed = true
    for (const pending of this.#pending.values()) {
      pending.reject(error)
    }
    this.#pending.clear()
  }
}

/** The browser's one tab, attached in flat mode: every command and event carries its session. */
export class MeetTab {
  private constructor(
    readonly browser: MeetChromium,
    readonly sessionId: string
  ) {}

  static async open(browser: MeetChromium): Promise<MeetTab> {
    const { targetInfos } = await browser.send<{
      targetInfos: { targetId: string; type: string }[]
    }>('Target.getTargets')
    const page = targetInfos.find((target) => target.type === 'page')
    const targetId =
      page?.targetId ??
      (await browser.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' }))
        .targetId
    const { sessionId } = await browser.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true
    })
    return new MeetTab(browser, sessionId)
  }

  send<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {}
  ): Promise<T> {
    return this.browser.send<T>(method, params, this.sessionId)
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    return this.browser.on(method, (params, sessionId) => {
      if (sessionId === this.sessionId) {
        listener(params)
      }
    })
  }

  /** Runs `expression` in the page and returns its (awaited) value; throws on a page exception. */
  async evaluate<T>(expression: string): Promise<T> {
    const answer = await this.send<{
      result: { value?: T }
      exceptionDetails?: { text?: string; exception?: { description?: string } }
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true })
    if (answer.exceptionDetails) {
      const details = answer.exceptionDetails
      throw new Error(details.exception?.description ?? details.text ?? 'page exception')
    }
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: returnByValue gives the expression's JSON value; the caller names the shape its own expression returns.
    return answer.result.value as T
  }

  /** A trusted click at the centre of the first visible element `finder` (a page expression
   *  returning an Element or null) finds; false when it finds none. */
  async click(finder: string): Promise<boolean> {
    const box = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const el = ${finder};
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return r.width && r.height ? { x: r.left + r.width / 2, y: r.top + r.height / 2 } : null;
    })()`)
    if (!box) {
      return false
    }
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y })
    for (const type of ['mousePressed', 'mouseReleased']) {
      await this.send('Input.dispatchMouseEvent', {
        type,
        x: box.x,
        y: box.y,
        button: 'left',
        clickCount: 1
      })
    }
    return true
  }

  async moveMouse(x: number, y: number): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y })
  }

  async typeText(text: string): Promise<void> {
    await this.send('Input.insertText', { text })
  }

  async screenshot(): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'png' })
    return Buffer.from(data, 'base64')
  }
}
