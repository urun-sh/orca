// The urun-live extension's door into a running chat agent (item 4471): Orca hands it the bridge or join
// command directly instead of queueing a prompt behind the chat's turn. The extension writes the door's
// address to $ORCA_USER_DATA/voice-control/<chat session id>.json at its session_start.
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const DOOR_ANSWER_MS = 5_000

type DoorAddress = { port: number; token: string }

function parseAddress(text: string): DoorAddress | null {
  const value: unknown = JSON.parse(text)
  if (typeof value !== 'object' || value === null) {
    return null
  }
  const { port, token } = value as Record<string, unknown>
  return typeof port === 'number' && Number.isInteger(port) && typeof token === 'string'
    ? { port, token }
    : null
}

/** Hands `command` to the urun-live extension of chat `sessionId`'s running agent. True once the
 *  extension has it; false when the chat has no door (no agent running, an extension without one, a
 *  stale address), so the caller sends the command as a prompt instead. */
export async function handToExtension(
  sessionId: string,
  command: string,
  signal: AbortSignal,
  dataDir = process.env.ORCA_USER_DATA
): Promise<boolean> {
  if (!dataDir || !/^[\w-]+$/.test(sessionId)) {
    return false
  }
  let address: DoorAddress | null
  try {
    address = parseAddress(
      await readFile(join(dataDir, 'voice-control', `${sessionId}.json`), 'utf8')
    )
  } catch {
    return false
  }
  if (!address) {
    return false
  }
  try {
    const response = await fetch(`http://127.0.0.1:${address.port}/command`, {
      method: 'POST',
      headers: { authorization: `Bearer ${address.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ command }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(DOOR_ANSWER_MS)])
    })
    if (response.status === 202) {
      return true
    }
    console.warn(
      `[voice] ${sessionId}'s urun-live answered ${response.status}; sending the command as a prompt`
    )
  } catch (error) {
    console.warn(
      `[voice] ${sessionId}'s urun-live did not answer (${error instanceof Error ? error.message : String(error)}); sending the command as a prompt`
    )
  }
  return false
}
