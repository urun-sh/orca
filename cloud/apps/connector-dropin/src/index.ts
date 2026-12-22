import { readFileSync } from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import { getRequestListener } from '@hono/node-server'
import { createConnectorDropin } from './app.js'
import { loadDropinConfig } from './dropin-config.js'

const config = loadDropinConfig()
const dropin = createConnectorDropin(config)
const listener = getRequestListener(dropin.app.fetch)
// orcad takes only an https connector origin; plain http is for local runs.
const server = config.tls
  ? createHttpsServer({ cert: readFileSync(config.tls.certFile), key: readFileSync(config.tls.keyFile) }, listener)
  : createHttpServer(listener)

dropin.start()
server.listen(config.port, () => {
  console.log(
    JSON.stringify({
      event: 'listening',
      port: config.port,
      tls: config.tls !== null,
      apps: config.slackApps.map((app) => ({ appId: app.appId, bot: app.bot }))
    })
  )
})

const shutdown = (): void => {
  const deadline = setTimeout(() => process.exit(1), 10_000)
  deadline.unref()
  server.close(() => {
    dropin.stop()
    process.exit(0)
  })
  server.closeAllConnections()
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
