import { CONNECTOR_LIMITS } from '@orca-cloud/connector-contract'
import { Hono } from 'hono'
import { createConnectorRoutes } from './connector-routes.js'
import { ConnectorSlackOutbound } from './connector-slack-outbound.js'
import { createConnectorTokenVerifier, type ConnectorTokenVerifier } from './connector-token.js'
import { ConnectorUpstream } from './connector-upstream.js'
import type { DropinConfig } from './dropin-config.js'
import { dropinMetrics, readDropinHealth } from './dropin-health.js'
import { DropinStore } from './dropin-store.js'
import { PollWaiters } from './poll-waiters.js'
import { SlackAppRegistry } from './slack-app-registry.js'
import { SlackIntake } from './slack-intake.js'
import { SlackPostQueue } from './slack-post-queue.js'
import { createSlackCall, type SlackCall } from './slack-web-api.js'

const EXPIRY_SWEEP_MS = 30_000

export type ConnectorDropin = {
  app: Hono
  store: DropinStore
  intake: SlackIntake
  apps: SlackAppRegistry
  posts: SlackPostQueue
  start(): void
  stop(): void
}

export function createConnectorDropin(
  config: DropinConfig,
  overrides: { call?: SlackCall; verify?: ConnectorTokenVerifier; now?: () => number; pollHoldMs?: number; fetch?: typeof fetch } = {}
): ConnectorDropin {
  const now = overrides.now ?? Date.now
  const call = overrides.call ?? createSlackCall()
  const store = new DropinStore(config.dbPath)
  const apps = new SlackAppRegistry(config.slackApps, call, now)
  const waiters = new PollWaiters()
  const posts = new SlackPostQueue(store, call, (appId) => apps.app(appId)?.botToken ?? null, now)
  const intake = new SlackIntake(store, apps, waiters, call, config.ownerSlackUsers, now)
  const outbound = new ConnectorSlackOutbound(store, apps, posts, intake, call)
  const upstream = config.upstreamUrl
    ? new ConnectorUpstream(config.upstreamUrl, (machine) => waiters.notify(machine), overrides.fetch, now)
    : null
  const verify =
    overrides.verify ??
    createConnectorTokenVerifier({
      jwksUrl: config.jwksUrl,
      issuer: config.tokenIssuer,
      audience: config.tokenAudience,
      allowedAccounts: config.allowedAccounts
    })

  const app = new Hono()
  app.get('/healthz', (c) => {
    const health = readDropinHealth(store, apps, config.stallMs, now())
    return c.json(health, health.ok ? 200 : 503)
  })
  app.get('/metrics', (c) =>
    c.text(dropinMetrics(readDropinHealth(store, apps, config.stallMs, now())), 200, {
      'content-type': 'text/plain; version=0.0.4'
    })
  )
  app.route(
    '/',
    createConnectorRoutes({ store, verify, waiters, outbound, posts, apps, call, upstream, now, ...(overrides.pollHoldMs ? { pollHoldMs: overrides.pollHoldMs } : {}) })
  )

  let sweep: NodeJS.Timeout | undefined
  return {
    app,
    store,
    intake,
    apps,
    posts,
    start() {
      posts.start()
      apps.start((slackApp, payload) => intake.onEvents(slackApp, payload))
      sweep = setInterval(() => {
        for (const expired of store.expireDeliveries(now(), CONNECTOR_LIMITS.leasedExpiryGraceMs)) {
          void outbound.onExpired(expired).catch(() => undefined)
        }
      }, EXPIRY_SWEEP_MS)
      sweep.unref()
    },
    stop() {
      clearInterval(sweep)
      upstream?.stop()
      apps.stop()
      posts.stop()
      store.close()
    }
  }
}
