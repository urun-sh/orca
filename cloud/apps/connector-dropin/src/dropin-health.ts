// /healthz fails (503) once a post sat unsent, or an app's Slack socket stayed down, past the stall
// limit: the alert that the outbound queue stopped draining. /metrics carries the same as gauges.
import type { DropinStore } from './dropin-store.js'
import type { SlackAppRegistry } from './slack-app-registry.js'

export type DropinHealth = {
  ok: boolean
  queue: { queued: number; oldestQueuedAgeSeconds: number; sent: number; failed: number }
  apps: { appId: string; connected: boolean; downSeconds: number; lastEventAgeSeconds: number | null }[]
  machines: { machine: string; lastPollAgeSeconds: number | null }[]
  deliveries: Record<string, number>
}

const seconds = (ms: number): number => Math.max(0, Math.round(ms / 1000))

export function readDropinHealth(store: DropinStore, apps: SlackAppRegistry, stallMs: number, now: number): DropinHealth {
  const posts = store.postStats()
  const oldestAgeMs = posts.oldestQueuedAt === null ? 0 : now - posts.oldestQueuedAt
  const sockets = apps.socketStatus().map((socket) => ({
    appId: socket.appId,
    connected: socket.connected,
    downSeconds: socket.downSince === null ? 0 : seconds(now - socket.downSince),
    lastEventAgeSeconds: socket.lastEventAt === null ? null : seconds(now - socket.lastEventAt)
  }))
  const stalled = oldestAgeMs > stallMs || sockets.some((socket) => socket.downSeconds * 1000 > stallMs)
  return {
    ok: !stalled,
    queue: { queued: posts.queued, oldestQueuedAgeSeconds: seconds(oldestAgeMs), sent: posts.sent, failed: posts.failed },
    apps: sockets,
    machines: store.hellos().map((host) => ({
      machine: host.machine,
      lastPollAgeSeconds: host.polledAt === null ? null : seconds(now - host.polledAt)
    })),
    deliveries: store.deliveryCounts()
  }
}

export function dropinMetrics(health: DropinHealth): string {
  const lines = [
    '# TYPE connector_dropin_post_queue_depth gauge',
    `connector_dropin_post_queue_depth ${health.queue.queued}`,
    '# TYPE connector_dropin_post_oldest_queued_age_seconds gauge',
    `connector_dropin_post_oldest_queued_age_seconds ${health.queue.oldestQueuedAgeSeconds}`,
    '# TYPE connector_dropin_posts gauge',
    `connector_dropin_posts{state="sent"} ${health.queue.sent}`,
    `connector_dropin_posts{state="failed"} ${health.queue.failed}`,
    '# TYPE connector_dropin_slack_socket_connected gauge',
    ...health.apps.map((app) => `connector_dropin_slack_socket_connected{app="${app.appId}"} ${app.connected ? 1 : 0}`),
    '# TYPE connector_dropin_slack_socket_down_seconds gauge',
    ...health.apps.map((app) => `connector_dropin_slack_socket_down_seconds{app="${app.appId}"} ${app.downSeconds}`),
    '# TYPE connector_dropin_machine_last_poll_age_seconds gauge',
    ...health.machines
      .filter((machine) => machine.lastPollAgeSeconds !== null)
      .map((machine) => `connector_dropin_machine_last_poll_age_seconds{machine="${machine.machine}"} ${machine.lastPollAgeSeconds}`),
    '# TYPE connector_dropin_deliveries gauge',
    ...Object.entries(health.deliveries).map(([state, count]) => `connector_dropin_deliveries{state="${state}"} ${count}`),
    '# TYPE connector_dropin_healthy gauge',
    `connector_dropin_healthy ${health.ok ? 1 : 0}`
  ]
  return `${lines.join('\n')}\n`
}
