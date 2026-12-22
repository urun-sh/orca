/** Host-shaped agent-session operation ids: the host admits a new id only near its embedded time. */

import { randomBytes } from 'node:crypto'
import type { StructuredMailSendRow } from '../../db/messages/structured-mail-send-store'
import type { StructuredMailResend } from '../structured-mail/structured-mail-custody'

export function mintAgentSessionOperationId(now: number): string {
  return `${String(now).padStart(13, '0')}-${randomBytes(16).toString('hex')}`
}

/** A send's id and mint time: a resend keeps its recorded ones unless it renews. */
export function structuredMailOperation(
  again: StructuredMailResend | undefined,
  now = Date.now()
): Pick<StructuredMailSendRow, 'operation_id' | 'minted_at_ms'> {
  return again && !again.renew
    ? { operation_id: again.row.operation_id, minted_at_ms: again.row.minted_at_ms }
    : { operation_id: mintAgentSessionOperationId(now), minted_at_ms: now }
}
