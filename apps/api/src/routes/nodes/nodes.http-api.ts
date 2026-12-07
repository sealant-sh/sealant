/**
 * Contract-first `ControlPlaneAPI` handlers for owner-scoped paired compute nodes (`/v1/nodes/*`).
 *
 * Every handler fails closed unless the caller presents a service key (or open dev mode) via
 * `requireServiceKeyOr`, and enforces owner scoping through `NodePairingService`.
 */
import {
  ControlPlaneAPI,
  NodeBadRequestError,
  NodeInternalServerError,
  NodeNotFoundError as ContractNodeNotFoundError,
  NodeUnauthorizedError,
  type RequestBudget,
  type RequestRefusal,
} from "@sealant/api-contracts";
import {
  NODE_WS_CLOSE_REVOKED,
  NodeNotFoundError,
  NodePairingInvalidError,
  NodePairingService,
  NodeWssHub,
} from "@sealant/workspaces";
import { Effect, Layer, Redacted } from "effect";
import type { HttpRouter } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { requireServiceKeyOr } from "../../services/service-principals.js";
import { formatComputeNodeWire } from "./nodes.routes.js";

const requireServiceKey = requireServiceKeyOr(
  () => new NodeUnauthorizedError({ message: "This route requires a service key." }),
);

export const NodesHandlers: Layer.Layer<
  HttpApiGroup.Service<"sealantControlPlaneApi", "nodes">,
  never,
  | RequestBudget
  | RequestRefusal
  | HttpRouter.Request<"Requires", NodePairingService>
  | HttpRouter.Request<"Requires", NodeWssHub>
> = HttpApiBuilder.group(ControlPlaneAPI, "nodes", (handlers) =>
  handlers
    .handle("createNodePairing", ({ payload }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const pairing = yield* NodePairingService;
        const created = yield* pairing
          .createPairing({
            ownerUserId: payload.ownerUserId,
            ...(payload.organizationId === undefined
              ? {}
              : { organizationId: payload.organizationId }),
            name: payload.name,
            ...(payload.ttlSeconds === undefined ? {} : { ttlSeconds: payload.ttlSeconds }),
          })
          .pipe(
            Effect.mapError((failure) =>
              failure instanceof NodePairingInvalidError
                ? new NodeBadRequestError({ message: failure.message })
                : new NodeInternalServerError({ message: failure.message }),
            ),
          );
        return {
          pairingId: created.pairingId,
          ownerUserId: created.ownerUserId,
          organizationId: created.organizationId,
          name: created.name,
          code: Redacted.value(created.code),
          expiresAt: created.expiresAt.toISOString(),
        };
      }),
    )
    .handle("listNodes", ({ query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const pairing = yield* NodePairingService;
        const hub = yield* NodeWssHub;
        const rows = yield* pairing
          .listNodes(query.ownerUserId)
          .pipe(
            Effect.mapError((failure) => new NodeInternalServerError({ message: failure.message })),
          );
        const nodes = yield* Effect.forEach(rows, (node) =>
          Effect.map(hub.connectionInfo(node.id), (live) => formatComputeNodeWire(node, live)),
        );
        return { nodes };
      }),
    )
    .handle("getNode", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const pairing = yield* NodePairingService;
        const hub = yield* NodeWssHub;
        const node = yield* pairing
          .getNode({ nodeId: params.nodeId, ownerUserId: query.ownerUserId })
          .pipe(
            Effect.mapError((failure) =>
              failure instanceof NodeNotFoundError
                ? new ContractNodeNotFoundError({ message: failure.message })
                : new NodeInternalServerError({ message: failure.message }),
            ),
          );
        const live = yield* hub.connectionInfo(node.id);
        return { node: formatComputeNodeWire(node, live) };
      }),
    )
    .handle("revokeNode", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const pairing = yield* NodePairingService;
        const hub = yield* NodeWssHub;
        const revoked = yield* pairing
          .revokeNode({ nodeId: params.nodeId, ownerUserId: query.ownerUserId })
          .pipe(
            Effect.mapError((failure) =>
              failure instanceof NodeNotFoundError
                ? new ContractNodeNotFoundError({ message: failure.message })
                : new NodeInternalServerError({ message: failure.message }),
            ),
          );
        const disconnected = yield* hub.disconnectNode(
          params.nodeId,
          NODE_WS_CLOSE_REVOKED,
          "revoked",
        );
        return {
          node: formatComputeNodeWire(revoked, undefined),
          disconnected,
        };
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "nodes">>(),
  Layer.satisfiesErrorType<never>(),
);
