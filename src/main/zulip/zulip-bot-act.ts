// A bot's reply or react in the Zulip conversation that woke its run, as `orca bot reply` and the
// connector RPCs ask for it: posted from this host as that bot, with no Orca Cloud.
import type { z } from 'zod'
import type { ConnectorAct } from '../../shared/rpc-contract/connectors/connector-params'
import { connectorPostAttempts } from '../external-conversations/connector-post-attempts'
import type { ReplyTarget } from '../external-conversations/external-conversation-types'
import type { VoiceTranscriptThread } from '../voice/voice-call-transcript'
import {
  ZulipRefusal,
  zulipConnector,
  type ZulipConnector,
  type ZulipFile
} from './zulip-connector'

export function connectedZulip(): ZulipConnector {
  const zulip = zulipConnector()
  if (!zulip?.connected()) {
    throw new ZulipRefusal(
      'connector_not_connected',
      "This Orca isn't connected to Zulip: its credential file is missing or Zulip is unreachable."
    )
  }
  return zulip
}

/** A call's transcript, into the Zulip topic or DM the call was asked from, as its bot. */
export function zulipTranscript(externalId: string): VoiceTranscriptThread {
  return {
    post: (text) => connectedZulip().post(externalId, text),
    attach: ({ name, text, comment }) =>
      connectedZulip().post(externalId, comment, [{ name, bytes: Buffer.from(text, 'utf8') }])
  }
}

/** Zulip's own errors, and a lost connection, as a refusal the CLI shows. */
export async function asZulip<T>(act: () => Promise<T>): Promise<T> {
  try {
    return await act()
  } catch (error) {
    if (error instanceof ZulipRefusal) {
      throw error
    }
    throw new ZulipRefusal(
      'connector_refused',
      `Zulip refused it (${error instanceof Error ? error.message : String(error)}).`
    )
  }
}

/** The reply as the bot; a refused one is taken back from the chat's post attempts. */
export async function replyOnZulip(
  botId: string,
  paneKey: string,
  postId: string | undefined,
  target: ReplyTarget,
  text: string,
  files: readonly ZulipFile[] = []
): Promise<void> {
  const zulip = connectedZulip()
  const refused = connectorPostAttempts.attempted(paneKey, postId, target.key.externalId)
  await asZulip(() =>
    zulip.reply(botId, { externalId: target.key.externalId, turnId: target.turnId }, text, files)
  ).catch((error: unknown) => {
    refused()
    throw error
  })
}

/** `connector.act` reply or react. Files go with `zulip.reply`, never through an upload slot. */
export async function actOnZulip(
  botId: string,
  paneKey: string,
  target: ReplyTarget,
  verb: 'reply' | 'react',
  ref: string | undefined,
  args: z.infer<typeof ConnectorAct>['args']
) {
  if (args.upload || args.stage || args.files) {
    throw new ZulipRefusal('zulip_files_inline', 'Zulip takes files with the reply.')
  }
  if (verb === 'react') {
    const zulip = connectedZulip()
    await asZulip(() => zulip.react(botId, ref ?? '', args.emoji ?? ''))
    return { ok: true as const, result: {} }
  }
  // Zulip has no buttons: the choices go as a list under the words.
  const choices = (args.choices ?? []).map((choice) => `- ${choice}`)
  const text = [args.text ?? '', ...choices].filter(Boolean).join('\n')
  await replyOnZulip(botId, paneKey, args.postId, target, text)
  return { ok: true as const, result: { place: target.place } }
}
