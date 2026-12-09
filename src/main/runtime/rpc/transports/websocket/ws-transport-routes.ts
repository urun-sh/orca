// Pages and sockets served beside the runtime's own on its listener (the voice page).
import type { IncomingMessage, RequestListener, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'

/** Each answers whether it took the request; the rest go to the web client and the runtime socket. */
export type WebSocketTransportRoutes = {
  request: (request: IncomingMessage, response: ServerResponse) => boolean
  upgrade: (request: IncomingMessage, socket: Duplex, head: Buffer) => boolean
  /** Ends what they upgraded, so the listener can close. */
  close: () => void
}

export function routedRequestListener(
  routes: WebSocketTransportRoutes | undefined,
  fallback: RequestListener
): RequestListener {
  if (!routes) {
    return fallback
  }
  return (request, response) => {
    if (!routes.request(request, response)) {
      fallback(request, response)
    }
  }
}
