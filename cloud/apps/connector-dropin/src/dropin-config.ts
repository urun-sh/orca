import { readFileSync } from 'node:fs'
import { z } from 'zod'

// One Slack app per Orca bot: its bot token (xoxb-) posts, its app-level token (xapp-, scope
// connections:write) opens the Socket Mode connection, and `bot` names the Orca bot by id or name.
const SlackAppSchema = z.object({
  botToken: z.string().startsWith('xoxb-'),
  appToken: z.string().startsWith('xapp-'),
  bot: z.string().min(1)
})
export type SlackAppConfig = z.infer<typeof SlackAppSchema> & { appId: string }

const SlackAppsSchema = z.record(z.string().regex(/^A[A-Z0-9]+$/), SlackAppSchema)

const commaList = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((entry) => entry.trim())
      .filter(Boolean)
  )

const EnvSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8443),
  DROPIN_TLS_CERT_FILE: z.string().min(1).optional(),
  DROPIN_TLS_KEY_FILE: z.string().min(1).optional(),
  DROPIN_DB_PATH: z.string().min(1).default('/data/connector-dropin.sqlite'),
  DROPIN_JWKS_URL: z.string().url().default('https://login.onorca.dev/.well-known/jwks.json'),
  DROPIN_TOKEN_ISSUER: z.string().min(1).optional(),
  DROPIN_TOKEN_AUDIENCE: z.string().min(1).optional(),
  // The Orca accounts (token sub) whose machines may connect; nobody else's token is taken.
  DROPIN_ALLOWED_ACCOUNTS: commaList.pipe(z.array(z.string()).min(1)),
  DROPIN_OWNER_SLACK_USERS: commaList,
  DROPIN_SLACK_APPS_FILE: z.string().min(1),
  // /healthz fails once the oldest unsent post or a dropped Slack socket is older than this.
  DROPIN_STALL_SECONDS: z.coerce.number().int().positive().default(300),
  // Bots whose Slack app has no tokens here pass through to this connector cloud; empty turns that off.
  DROPIN_UPSTREAM_URL: z.union([z.literal(''), z.string().url()]).default('https://connector.orca.dev')
})

export type DropinConfig = {
  port: number
  tls: { certFile: string; keyFile: string } | null
  dbPath: string
  jwksUrl: string
  tokenIssuer: string | undefined
  tokenAudience: string | undefined
  allowedAccounts: readonly string[]
  ownerSlackUsers: readonly string[]
  slackApps: readonly SlackAppConfig[]
  stallMs: number
  upstreamUrl: string | null
}

export function loadDropinConfig(env: NodeJS.ProcessEnv = process.env): DropinConfig {
  const parsed = EnvSchema.parse(env)
  if (Boolean(parsed.DROPIN_TLS_CERT_FILE) !== Boolean(parsed.DROPIN_TLS_KEY_FILE)) {
    throw new Error('DROPIN_TLS_CERT_FILE and DROPIN_TLS_KEY_FILE go together')
  }
  const apps = SlackAppsSchema.parse(JSON.parse(readFileSync(parsed.DROPIN_SLACK_APPS_FILE, 'utf8')))
  return {
    port: parsed.PORT,
    tls:
      parsed.DROPIN_TLS_CERT_FILE && parsed.DROPIN_TLS_KEY_FILE
        ? { certFile: parsed.DROPIN_TLS_CERT_FILE, keyFile: parsed.DROPIN_TLS_KEY_FILE }
        : null,
    dbPath: parsed.DROPIN_DB_PATH,
    jwksUrl: parsed.DROPIN_JWKS_URL,
    tokenIssuer: parsed.DROPIN_TOKEN_ISSUER,
    tokenAudience: parsed.DROPIN_TOKEN_AUDIENCE,
    allowedAccounts: parsed.DROPIN_ALLOWED_ACCOUNTS,
    ownerSlackUsers: parsed.DROPIN_OWNER_SLACK_USERS,
    slackApps: Object.entries(apps).map(([appId, app]) => ({ appId, ...app })),
    stallMs: parsed.DROPIN_STALL_SECONDS * 1000,
    upstreamUrl: parsed.DROPIN_UPSTREAM_URL || null
  }
}
