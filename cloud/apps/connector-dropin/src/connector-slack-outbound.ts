// What a machine says back lands in Slack here: replies, a legacy turn end's answer, a waiting
// prompt's notice, and a refused request's note. Every post goes through the queue, keyed once.
import { CHAT_GONE_REFUSAL, parseConnectorRef, type ConnectorDeliveryResult, type ConnectorEvent } from '@orca-cloud/connector-contract'
import type { DropinStore, PostState, StoredDelivery } from './dropin-store.js'
import type { SlackAppRegistry } from './slack-app-registry.js'
import type { SlackIntake } from './slack-intake.js'
import type { SlackPostQueue } from './slack-post-queue.js'
import type { SlackCall } from './slack-web-api.js'

const RECEIVED_REACTION = 'eyes'

export class ConnectorSlackOutbound {
  constructor(
    private readonly store: DropinStore,
    private readonly apps: SlackAppRegistry,
    private readonly posts: SlackPostQueue,
    private readonly intake: SlackIntake,
    private readonly call: SlackCall
  ) {}

  /** Null when the conversation is not one of this drop-in's threads. */
  async postInConversation(externalId: string, key: string, text: string): Promise<PostState | null> {
    const conversation = this.store.conversation(externalId)
    if (!conversation) return null
    return this.posts.post({
      key,
      appId: conversation.appId,
      channel: conversation.channel,
      threadTs: conversation.threadTs,
      text
    })
  }

  async onEvent(event: ConnectorEvent): Promise<void> {
    if (event.kind === 'turn-ended') {
      // A turn end the machine did not answer through replies carries the answer itself.
      if (event.stateOnly || event.origin === 'local' || !event.lastAssistantMessage?.trim()) return
      await this.postInConversation(event.conversation.externalId, `turn:${event.conversation.externalId}:${event.turnId}`, event.lastAssistantMessage)
      return
    }
    if (event.kind === 'prompt' && !event.answered && event.prompt.raisedBy !== 'orca') {
      const prompt = event.prompt
      const what = prompt.kind === 'approval' ? (prompt.summary ?? prompt.tool) : prompt.kind === 'question' ? prompt.question : (prompt.text ?? '')
      await this.postInConversation(
        event.conversation.externalId,
        `prompt:${event.conversation.externalId}:${prompt.promptId}`,
        `Waiting on an answer in Orca${what ? `: ${what}` : '.'}`
      )
    }
  }

  async onReceived(delivery: StoredDelivery): Promise<void> {
    const conversation = this.store.conversation(delivery.externalId)
    const asker = delivery.body.asker as { messageRef?: string } | undefined
    const ref = asker?.messageRef ? parseConnectorRef(asker.messageRef) : null
    const app = conversation ? this.apps.app(conversation.appId) : null
    if (!app || !ref?.messageId) return
    await this.call('reactions.add', app.botToken, { channel: ref.containerId, timestamp: ref.messageId, name: RECEIVED_REACTION })
  }

  async onDone(delivery: StoredDelivery, result: ConnectorDeliveryResult): Promise<void> {
    if (result.outcome === 'refused' && result.reason === CHAT_GONE_REFUSAL) {
      this.intake.restartGoneChat(delivery)
      return
    }
    if (result.outcome === 'refused' || result.outcome === 'expired' || result.outcome === 'unsupported') {
      const why = result.outcome === 'refused' ? result.reason : result.outcome
      await this.postInConversation(delivery.externalId, `settled:${delivery.deliveryId}`, `The bot didn't take this message (${why}).`)
    }
  }

  async onExpired(delivery: StoredDelivery): Promise<void> {
    await this.postInConversation(
      delivery.externalId,
      `settled:${delivery.deliveryId}`,
      "The bot's computer didn't pick this message up in time. Please ask again."
    )
  }
}
