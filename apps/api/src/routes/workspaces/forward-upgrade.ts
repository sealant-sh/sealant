import type { IncomingMessage, Server } from "node:http";

import {
  FORWARD_REFUSED_CLOSE_CODE,
  FORWARD_V2_MAX_FRAME_BYTES,
  FORWARD_V2_SUBPROTOCOL,
  type ForwardRefusalReason,
  type BudgetExceededError,
  forwardRefusedFrame,
} from "@sealant/api-contracts";
import { Effect } from "effect";
import { type WebSocket, WebSocketServer } from "ws";

import { acceptWebSocket, closeWithinGrace } from "../web-sockets.js";

const upgradeHeads = new WeakMap<IncomingMessage, Buffer>();

/**
 * Node hands an upgrade's first bytes past the request head only to `upgrade` listeners. This one
 * is registered at creation, before Effect's, so the v2 route can pass them on to `ws`.
 */
export const captureUpgradeHeads = <S extends Server>(server: S): S => {
  server.on("upgrade", (request: IncomingMessage, _socket, head: Buffer) => {
    upgradeHeads.set(request, head);
  });
  return server;
};

/**
 * The bytes after the head of a request Node delivered as an upgrade. Any other request has none,
 * even one with an `Upgrade` header: without `Connection: upgrade` its socket still belongs to the
 * HTTP parser.
 */
export const upgradeHeadOf = (request: IncomingMessage): Buffer | undefined =>
  upgradeHeads.get(request);

const forwardSockets = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  perMessageDeflate: false,
  maxPayload: FORWARD_V2_MAX_FRAME_BYTES,
  handleProtocols: (offered) =>
    offered.has(FORWARD_V2_SUBPROTOCOL) ? FORWARD_V2_SUBPROTOCOL : false,
});

export const offersForwardV2 = (header: string | undefined): boolean =>
  header !== undefined &&
  header
    .split(",")
    .map((protocol) => protocol.trim())
    .includes(FORWARD_V2_SUBPROTOCOL);

export function refuseDataBeforeReady(this: WebSocket) {
  this.close(1002, "data before ready");
}

/** Upgrades a forward socket; data that arrives before the forward is ready closes it. */
export const acceptForwardSocket = (request: IncomingMessage, head: Buffer) =>
  acceptWebSocket(forwardSockets, request, head, (socket) => {
    socket.on("message", refuseDataBeforeReady);
  });

export const refuseForward = (
  socket: WebSocket,
  refusal: {
    readonly reason: ForwardRefusalReason;
    readonly message: string;
    readonly budget?: BudgetExceededError;
  },
) =>
  Effect.suspend(() => {
    socket.send(
      JSON.stringify(forwardRefusedFrame(refusal.reason, refusal.message, refusal.budget)),
    );
    return closeWithinGrace(socket, FORWARD_REFUSED_CLOSE_CODE, "refused");
  });
