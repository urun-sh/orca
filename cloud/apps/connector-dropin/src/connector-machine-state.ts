import type { ConnectorHelloRequest } from '@orca-cloud/connector-contract'
import type { DropinStore } from './dropin-store.js'

// What the drop-in keeps of each bot a machine's hello lists: enough to route and admit.
export type ConnectorBot = {
  id: string
  name: string
  agent: string
  paused: boolean
  // Slack user ids the owner lets ask it, from its members and its Slack workspace rows.
  slackMembers: string[]
}

type HelloBot = NonNullable<ConnectorHelloRequest['bots']>[number]

export function connectorBotOf(bot: HelloBot): ConnectorBot {
  const slackRows = (bot.sharedAppWorkspaces ?? []).filter((workspace) => workspace.source === 'slack')
  return {
    id: bot.id,
    name: bot.name,
    agent: bot.agent,
    paused: bot.paused,
    slackMembers: [...new Set([...bot.members, ...slackRows.flatMap((workspace) => workspace.members)])]
  }
}

/** The machine hosting the bot a Slack app is for, by bot id or else by name; the latest poller wins. */
export function findBotHost(store: DropinStore, botRef: string): { machine: string; bot: ConnectorBot } | null {
  const lowered = botRef.toLowerCase()
  const hosts = store.hellos().sort((a, b) => (b.polledAt ?? 0) - (a.polledAt ?? 0))
  for (const match of [(bot: ConnectorBot) => bot.id === botRef, (bot: ConnectorBot) => bot.name.toLowerCase() === lowered]) {
    for (const host of hosts) {
      const bot = host.bots.find(match)
      if (bot) return { machine: host.machine, bot }
    }
  }
  return null
}
