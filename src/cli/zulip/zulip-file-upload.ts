// A file for Zulip, moved to the host's chat attachment store in chunks: one RPC message holds under
// 1 MiB, and the host may not be able to read the CLI's paths.
import { readFile } from 'node:fs/promises'
import {
  AGENT_SESSION_ATTACHMENT_CHUNK_BYTES,
  type AgentSessionAttachmentUploadCommitResult,
  type AgentSessionAttachmentUploadStartResult
} from '../../shared/agent-session/agent-session-attachments'
import { ZULIP_MAX_FILE_BYTES } from '../../shared/rpc-contract/zulip-params'
import type { RuntimeClient } from '../runtime/client'
import { RuntimeClientError } from '../runtime/connection/types'
import type { LocalFile } from '../slack/slack-action-files'

/** Each file as `zulip.post` and `zulip.reply` name it; an oversized one stops them all. */
export async function uploadZulipFiles(
  client: Pick<RuntimeClient, 'call'>,
  sessionId: string,
  files: readonly LocalFile[]
): Promise<{ name: string; path: string }[]> {
  const oversized = files.find((file) => file.size > ZULIP_MAX_FILE_BYTES)
  if (oversized) {
    throw new RuntimeClientError(
      'invalid_argument',
      `${oversized.name} is over the ${ZULIP_MAX_FILE_BYTES / (1024 * 1024)} MiB limit for a Zulip file; nothing was posted.`
    )
  }
  const uploaded: { name: string; path: string }[] = []
  for (const file of files) {
    uploaded.push({ name: file.name, path: await uploadOne(client, sessionId, file) })
  }
  return uploaded
}

async function uploadOne(
  client: Pick<RuntimeClient, 'call'>,
  sessionId: string,
  file: LocalFile
): Promise<string> {
  const bytes = await readFile(file.path)
  const { uploadId } = (
    await client.call<AgentSessionAttachmentUploadStartResult>('agentSessionAttachment.uploadStart', {
      sessionId,
      name: file.name,
      byteLength: bytes.byteLength
    })
  ).result
  try {
    for (let offset = 0; offset < bytes.byteLength; offset += AGENT_SESSION_ATTACHMENT_CHUNK_BYTES) {
      await client.call('agentSessionAttachment.uploadAppend', {
        uploadId,
        offset,
        contentBase64: bytes
          .subarray(offset, offset + AGENT_SESSION_ATTACHMENT_CHUNK_BYTES)
          .toString('base64')
      })
    }
    const committed = await client.call<AgentSessionAttachmentUploadCommitResult>(
      'agentSessionAttachment.uploadCommit',
      { uploadId }
    )
    return committed.result.path
  } catch (error) {
    // Frees the host's upload slot; the original failure is what the caller needs.
    await client.call('agentSessionAttachment.uploadAbort', { uploadId }).catch(() => {})
    throw error
  }
}
