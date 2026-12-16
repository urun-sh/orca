// Pass-through to connector.orca.dev for the bots whose Slack app has no tokens here, so one
// ORCA_CONNECTOR_URL can move a machine while only some of its bots are cut over. The machine's own
// requests go up unchanged except helloRev, which the upstream assigns for its side of the hello.
import {
  CONNECTOR_LIMITS,
  CONNECTOR_PATHS,
  ConnectorHelloResponseSchema,
  ConnectorPollResponseSchema,
  type ConnectorHelloResponse
} from '@orca-cloud/connector-contract'

const FORWARD_TIMEOUT_MS = 15_000
const DOWN_BACKOFF_MS = 30_000
// An upstream that told the machine to stop is asked again only this much later.
const STOPPED_MS = 3_600_000
// The upstream poll keeps going while the machine polls here; it stops once the machine went quiet.
const POLL_WHILE_HEARD_MS = 90_000
const UNFORWARDED_HEADERS = ['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding']

type Json = Record<string, unknown>

type Session = {
  hello: string
  headers: Headers
  // The upstream's helloRev for this machine; null until a hello it took, and after it asked for one.
  rev: number | null
  // The upstream asked for a hello the machine must send itself, so its snapshot events follow.
  helloOwed: boolean
  downUntil: number
  polling: boolean
  probing: boolean
  heardAt: number
  deliveries: Json[]
  unsettled: Json[]
}

export type UpstreamPassed = { deliveries: Json[]; unsettled: Json[] }

export class ConnectorUpstream {
  private readonly sessions = new Map<string, Session>()
  private readonly stopping = new AbortController()

  constructor(
    private readonly origin: string,
    private readonly onArrive: (machine: string) => void,
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly now: () => number = Date.now
  ) {}

  stop(): void {
    this.stopping.abort()
  }

  /** The request as the machine sent it, or null when the upstream could not be reached. */
  async forward(method: string, path: string, incoming: Headers, body?: string, timeoutMs = FORWARD_TIMEOUT_MS): Promise<Response | null> {
    const headers = new Headers(incoming)
    for (const name of UNFORWARDED_HEADERS) headers.delete(name)
    try {
      return await this.fetchImpl(new URL(path, this.origin), {
        method,
        headers,
        body,
        signal: AbortSignal.any([AbortSignal.timeout(timeoutMs), this.stopping.signal])
      })
    } catch (error) {
      console.warn(JSON.stringify({ event: 'upstream_unreachable', path, error: String(error) }))
      return null
    }
  }

  /** Says the machine's hello upstream; null when the upstream did not take it, and the machine goes on without it. */
  async hello(machine: string, hello: string, headers: Headers): Promise<ConnectorHelloResponse | null> {
    const session: Session = {
      hello,
      headers,
      rev: null,
      helloOwed: false,
      downUntil: 0,
      polling: false,
      probing: false,
      heardAt: this.now(),
      deliveries: this.sessions.get(machine)?.deliveries ?? [],
      unsettled: []
    }
    this.sessions.set(machine, session)
    return this.sayHello(session)
  }

  helloOwed(machine: string): boolean {
    return this.sessions.get(machine)?.helloOwed ?? false
  }

  /** The machine polled: keep its upstream poll running, or see whether a down upstream is back. */
  heard(machine: string, headers: Headers): void {
    const session = this.sessions.get(machine)
    if (!session) return
    session.headers = headers
    session.heardAt = this.now()
    if (session.helloOwed || this.now() < session.downUntil) return
    if (session.rev === null) {
      if (session.probing) return
      session.probing = true
      // A hello it takes again only counts once the machine says one, with its snapshot.
      void this.sayHello(session).then((answer) => {
        session.probing = false
        if (!answer) return
        session.helloOwed = true
        this.onArrive(machine)
      })
      return
    }
    if (!session.polling) void this.pollWhileHeard(machine, session)
  }

  /** Upstream deliveries and unsettled waiting for the machine's poll, at most `room` deliveries. */
  take(machine: string, room: number): UpstreamPassed {
    const session = this.sessions.get(machine)
    if (!session) return { deliveries: [], unsettled: [] }
    const passed = { deliveries: session.deliveries.splice(0, room), unsettled: session.unsettled }
    session.unsettled = []
    return passed
  }

  has(machine: string): boolean {
    const session = this.sessions.get(machine)
    return Boolean(session && (session.deliveries.length || session.unsettled.length || session.helloOwed))
  }

  /** Sends acks or events for the upstream's side under its helloRev. One it cannot take now is dropped: the hello it then asks for lists them again. */
  async pass(machine: string, path: string, body: Json): Promise<void> {
    const session = this.sessions.get(machine)
    if (!session || session.rev === null) {
      console.warn(JSON.stringify({ event: 'upstream_dropped', path, reason: 'no_upstream_hello' }))
      return
    }
    const answer = await this.forward('POST', path, session.headers, JSON.stringify({ ...body, helloRev: session.rev }))
    if (answer?.ok) return
    console.warn(JSON.stringify({ event: 'upstream_dropped', path, status: answer?.status ?? null }))
    session.rev = null
    if (answer?.status === 409) {
      session.helloOwed = true
      this.onArrive(machine)
      return
    }
    session.downUntil = this.now() + DOWN_BACKOFF_MS
  }

  private async sayHello(session: Session): Promise<ConnectorHelloResponse | null> {
    const answer = await this.forward('PUT', CONNECTOR_PATHS.hello, session.headers, session.hello)
    const parsed = answer?.ok ? ConnectorHelloResponseSchema.safeParse(await answer.json().catch(() => undefined)) : null
    if (!parsed?.success) {
      console.warn(JSON.stringify({ event: 'upstream_hello_failed', status: answer?.status ?? null }))
      session.rev = null
      session.downUntil = this.now() + DOWN_BACKOFF_MS
      return null
    }
    session.rev = parsed.data.helloRev
    session.helloOwed = false
    return parsed.data
  }

  private async pollWhileHeard(machine: string, session: Session): Promise<void> {
    session.polling = true
    try {
      while (
        session.rev !== null &&
        !this.stopping.signal.aborted &&
        this.sessions.get(machine) === session &&
        this.now() - session.heardAt < POLL_WHILE_HEARD_MS
      ) {
        const answer = await this.forward(
          'POST',
          CONNECTOR_PATHS.poll,
          session.headers,
          JSON.stringify({ v: 1, helloRev: session.rev }),
          CONNECTOR_LIMITS.pollTimeoutMs
        )
        if (answer?.status === 409) {
          session.rev = null
          session.helloOwed = true
          this.onArrive(machine)
          return
        }
        const body: unknown = answer?.ok ? await answer.json().catch(() => undefined) : undefined
        if (!ConnectorPollResponseSchema.safeParse(body).success) {
          console.warn(JSON.stringify({ event: 'upstream_poll_failed', status: answer?.status ?? null }))
          session.downUntil = this.now() + DOWN_BACKOFF_MS
          return
        }
        // Kept as the upstream sent them, so fields this drop-in does not know reach the machine.
        const polled = body as { serverNow: number; deliveries: Json[]; unsettled?: Json[]; control?: { stop?: string; pausedForMs?: number; reconnect?: true } }
        // Deadlines move onto this server's clock, which the machine's poll answer carries.
        const shift = this.now() - polled.serverNow
        session.deliveries.push(...polled.deliveries.map((delivery) => ({ ...delivery, expiresAt: Number(delivery.expiresAt) + shift })))
        session.unsettled.push(...(polled.unsettled ?? []))
        if (polled.deliveries.length || polled.unsettled?.length) this.onArrive(machine)
        // The upstream's control governs only its side; passed on, it would stop or pause the seeded bots too.
        const { control } = polled
        if (control) console.warn(JSON.stringify({ event: 'upstream_control', control }))
        if (control?.reconnect) {
          session.rev = null
          session.helloOwed = true
          this.onArrive(machine)
          return
        }
        if (control?.stop || control?.pausedForMs) {
          session.downUntil = this.now() + (control.pausedForMs ?? STOPPED_MS)
          return
        }
      }
    } finally {
      session.polling = false
    }
  }
}
