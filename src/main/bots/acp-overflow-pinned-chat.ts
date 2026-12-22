import type { RuntimeStore } from '../runtime/construction/runtime-store-contract'
import type { BotController } from './bot-controller'
import { botOfSession } from './bot-session-tabs'

/** Whether a chat stays on this host when its agent resumes at the admission cap: the chats a new
 *  start exempts from the cap, a bot's Home Chat, any chat of a bot tagged LTX, and a run chat of
 *  an automation tagged LTX. */
export function acpOverflowPinnedChat(
  sessionId: string,
  deps: {
    bots: Pick<BotController, 'list'>
    store: Pick<RuntimeStore, 'listAutomations' | 'listAutomationRunsByAutomation'>
  }
): boolean {
  if (
    deps.bots.list().some((bot) => bot.chatSessionId === sessionId) ||
    botOfSession(deps.bots, sessionId)?.ltx === true
  ) {
    return true
  }
  const ltx = (deps.store.listAutomations?.() ?? []).filter((automation) => automation.ltx === true)
  if (ltx.length === 0) {
    return false
  }
  const runs = deps.store.listAutomationRunsByAutomation?.(ltx.map((automation) => automation.id))
  return [...(runs?.values() ?? [])].some((list) =>
    list.some((run) => run.chatSessionId === sessionId)
  )
}
