/**
 * Paired compute node outbound WebSocket — `GET /v1/nodes/connect` (ADR 0030 §4.A).
 *
 * Auth: strictly `Authorization: Bearer <node-token>` (never `?token=`). Validated fail-closed via
 * `NodePairingService.authenticateNodeToken` BEFORE accepting the WebSocket upgrade.
 */
import type { IncomingMessage } from "node:http";

import { NodeHttpServerRequest } from "@effect/platform-node";
import {
  NODE_FRAME_HEADER_BYTES,
  NODE_MAX_FRAME_PAYLOAD_BYTES,
  NODE_WS_SUBPROTOCOL,
  NodeAuthRefusedError,
  NodePairingService,
  NodeWssHub,
} from "@sealant/workspaces";
import { Effect, type Layer, Redacted, Result } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { WebSocketServer } from "ws";

import { bearerSecretOf } from "../../services/service-principals.js";
import { acceptWebSocket, WebSocketLiveness } from "../web-sockets.js";
import { upgradeHeadOf } from "../workspaces/forward-upgrade.js";

const nodeSockets = new WebSocketServer({
  noServer: true,
  clientTracking: false,
  maxPayload: NODE_FRAME_HEADER_BYTES + NODE_MAX_FRAME_PAYLOAD_BYTES,
  handleProtocols: (protocols) =>
    protocols.has(NODE_WS_SUBPROTOCOL) ? NODE_WS_SUBPROTOCOL : false,
});

export const NodeConnectRoute: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", NodePairingService>
  | HttpRouter.Request<"Requires", NodeWssHub>
> = HttpRouter.add("GET", "/v1/nodes/connect", (request) =>
  Effect.gen(function* () {
    const secret = bearerSecretOf({
      authorization: request.headers["authorization"],
      queryToken: null,
    });
    if (secret === undefined) {
      return HttpServerResponse.jsonUnsafe(
        { error: "UnauthorizedError", message: "Compute node bearer token is required." },
        { status: 401 },
      );
    }

    const pairing = yield* NodePairingService;
    const authResult = yield* Effect.result(pairing.authenticateNodeToken(Redacted.make(secret)));
    if (Result.isFailure(authResult)) {
      const failure = authResult.failure;
      const status = failure instanceof NodeAuthRefusedError ? 401 : 500;
      return HttpServerResponse.jsonUnsafe(
        {
          error: failure instanceof NodeAuthRefusedError ? "NodeAuthRefusedError" : "InternalError",
          message: failure.message,
        },
        { status },
      );
    }
    const authed = authResult.success;

    const incoming: IncomingMessage = NodeHttpServerRequest.toIncomingMessage(request);
    const head = upgradeHeadOf(incoming);
    if (head === undefined) {
      return HttpServerResponse.text("Open this route as a WebSocket.", {
        status: 426,
        headers: { upgrade: "websocket" },
      });
    }

    const hub = yield* NodeWssHub;
    const liveness = yield* WebSocketLiveness;

    yield* Effect.scoped(
      Effect.gen(function* () {
        // Accept paused (default `pauseUntilRead`): `NodeWssHub.attachConnection` resumes once
        // DB admission, active registration, and frame handlers are all live.
        const socket = yield* acceptWebSocket(nodeSockets, incoming, head);
        yield* hub.attachConnection({
          nodeId: authed.nodeId,
          ownerUserId: authed.ownerUserId,
          scope: authed.scope,
          organizationId: authed.organizationId,
          socket,
          liveness,
        });
      }),
    ).pipe(Effect.catchTag("SocketNeverOpened", () => Effect.void));

    return HttpServerResponse.empty();
  }),
);
