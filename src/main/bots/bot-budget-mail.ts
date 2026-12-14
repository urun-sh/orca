// Which budget lane a mail turn spends, and whether a person caused it, for the structured mail lane.
import * as z from 'zod'
import { BOT_ITEM_MAIL_SENDER } from '../../shared/bots/bot-item-note-runs'
import type { MessageRow } from '../runtime/orchestration/db/orchestration-records'
import type { StructuredMailOwner } from '../runtime/orchestration/mailbox/structured-pointer/structured-mailbox-pointer-host-contract'
import type { Bot } from '../../shared/bot-types'
import {
  botBudgetAdmission,
  type BudgetAdmissionGate,
  type BudgetTurn
} from './bot-budget-admission'

/** What item mail records of its changes: the items, and the kind of actor that made them. */
export type BotItemMailFacts = { itemNumbers: number[]; byOwner: boolean }

const ItemMailPayload = z.object({
  botItems: z.array(z.object({ number: z.number().int() })).default([]),
  itemActor: z.string().optional()
})

/** Item mail's own facts. Only Orca's item sender is believed: any other sender's payload is a
 *  caller's, which may claim any item. */
export function botItemMailFacts(
  message: Pick<MessageRow, 'from_handle' | 'payload'>
): BotItemMailFacts | null {
  if (message.from_handle !== BOT_ITEM_MAIL_SENDER || !message.payload) {
    return null
  }
  try {
    const payload = ItemMailPayload.parse(JSON.parse(message.payload))
    return {
      itemNumbers: payload.botItems.map((item) => item.number),
      byOwner: payload.itemActor === 'owner'
    }
  } catch {
    return null
  }
}

/** The turn this mail would start: a person's only when it is the owner's item change; tied to the
 *  items item mail names, or the open item a worker's report was started for. */
export function mailBudgetTurn(
  botId: string,
  message: Pick<MessageRow, 'from_handle' | 'payload'>,
  reportItemNumber: number | null
): BudgetTurn {
  const item = botItemMailFacts(message)
  return {
    botId,
    human: item?.byOwner === true,
    itemNumbers: item ? item.itemNumbers : reportItemNumber === null ? [] : [reportItemNumber]
  }
}

/** The owner's budget check for a session's mail: held unless its bot may take a new turn now;
 *  `release` runs when it may. A session no bot owns is never held. */
export function budgetHoldsMail(
  botOf: (sessionId: string) => Pick<Bot, 'id'> | null,
  gate: Pick<BudgetAdmissionGate, 'hold'> = botBudgetAdmission
): NonNullable<StructuredMailOwner['budgetHeld']> {
  return (sessionId, message, release, itemNumber) => {
    const bot = botOf(sessionId)
    return bot
      ? gate.hold(
          `mail:${message.id}`,
          mailBudgetTurn(bot.id, message, itemNumber ?? null),
          release
        )
      : false
  }
}
