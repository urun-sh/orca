import type { CommandSpec } from '../discovery/command-spec'
import { CLI_GLOBAL_FLAGS as GLOBAL_FLAGS } from '../../shared/cli/cli-argument-boundary'
import { TEXT_FILE } from './slack'

export const ZULIP_COMMAND_SPECS: CommandSpec[] = [
  {
    path: ['zulip', 'post'],
    summary: 'Post to a Zulip channel topic as this bot',
    usage:
      'orca zulip post --channel <name> --topic <topic> [--text <text> | --text-file <path|->] [--file <path>]... [--json]',
    allowedFlags: [...GLOBAL_FLAGS, 'channel', 'topic', 'text', 'text-file', 'file'],
    notes: [
      "Run it from a bot's chat. It posts as you, by the channel's name (without #) and a topic; a new topic starts one.",
      'To answer the Zulip topic or DM that woke you, use `orca bot reply` instead.',
      'Zulip Markdown: @**Full Name** mentions someone (and wakes that bot), #**channel>topic** links a topic.',
      TEXT_FILE
    ]
  },
  {
    path: ['zulip', 'provision'],
    summary: 'Make or update a Zulip bot user for every Orca bot on this host',
    usage: 'orca zulip provision [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      "Each bot gets its own Zulip user with its name and picture, owned by the credential's member, and joins every public channel.",
      'Safe to run again: it renames and re-pictures bots that exist and adds new ones.'
    ]
  },
  {
    path: ['zulip', 'call-link'],
    summary: "Print a new call room on this Zulip's own call server (Jitsi)",
    usage: 'orca zulip call-link [--json]',
    allowedFlags: [...GLOBAL_FLAGS],
    notes: [
      "The room is what Zulip's call button makes. Join it with `orca bot join <link>` and post the link so people can join you."
    ]
  }
]
