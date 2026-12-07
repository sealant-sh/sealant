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
  NodeServiceUnavailableError,
  NodeUnauthorizedError,
  type NodeResourceTunnelStatusWire,
  type RequestBudget,
  type RequestRefusal,
} from "@sealant/api-contracts";
import {
  NODE_WS_CLOSE_REVOKED,
  NodeNotFoundError,
  NodePairingInvalidError,
  NodePairingService,
  NodeWssHub,
  PairedNodeResourceTunnelManager,
  type PairedNodeResourceTunnelError,
  type PairedNodeResourceTunnelStatus,
} from "@sealant/workspaces";
import { Effect, Layer, Redacted } from "effect";
import type { HttpRouter } from "effect/http";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { requireServiceKeyOr } from "../../services/service-principals.js";
import { formatComputeNodeWire } from "./nodes.routes.js";

const requireServiceKey = requireServiceKeyOr(
  () => new NodeUnauthorizedError({ message: "This route requires a service key." }),
);

const formatTunnelWire = (
  status: PairedNodeResourceTunnelStatus,
): NodeResourceTunnelStatusWire => ({
  runId: status.runId,
  nodeId: status.nodeId,
  ownerUserId: status.ownerUserId,
  streamId: status.streamId,
  keyGeneration: status.keyGeneration,
  reachSubnet: status.reachSubnet,
  aliases: [...status.aliases],
  gatewayPublicKey: status.gatewayPublicKey,
  clientPublicKey: status.clientPublicKey,
  tunnelCidr: status.tunnelCidr,
  gatewayIp: status.gatewayIp,
  clientIp: status.clientIp,
  dnsIp: status.dnsIp,
  mtu: status.mtu,
  attached: status.attached,
  createdAt: status.createdAt.toISOString(),
  rotatedAt: status.rotatedAt === null ? null : status.rotatedAt.toISOString(),
});

const mapTunnelReadError = (failure: PairedNodeResourceTunnelError) => {
  if (failure.code === "not-found" || failure.code === "unauthorized") {
    return new ContractNodeNotFoundError({ message: "Compute node resource tunnel not found." });
  }
  if (failure.code === "invalid-policy") {
    return new NodeBadRequestError({
      message: "Resource tunnel request violated network policy.",
    });
  }
  // Never echo internal or remote-node diagnostics in 500 responses (prevents key leakage).
  return new NodeInternalServerError({
    message: "Failed to process paired-node resource tunnel request.",
  });
};

const mapTunnelRotateError = (failure: PairedNodeResourceTunnelError) => {
  if (failure.code === "offline") {
    return new NodeServiceUnavailableError({
      message: "Compute node or resource gateway is offline.",
    });
  }
  return mapTunnelReadError(failure);
};

export const NodesHandlers: Layer.Layer<
  HttpApiGroup.Service<"sealantControlPlaneApi", "nodes">,
  never,
  | RequestBudget
  | RequestRefusal
  | HttpRouter.Request<"Requires", NodePairingService>
  | HttpRouter.Request<"Requires", NodeWssHub>
  | HttpRouter.Request<"Requires", PairedNodeResourceTunnelManager>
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
        const manager = yield* PairedNodeResourceTunnelManager;
        yield* manager.revokeNode(params.nodeId);
        return {
          node: formatComputeNodeWire(revoked, undefined),
          disconnected,
        };
      }),
    )
    .handle("listNodeTunnels", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const manager = yield* PairedNodeResourceTunnelManager;
        const list = yield* manager
          .listForNode({ nodeId: params.nodeId, ownerUserId: query.ownerUserId })
          .pipe(Effect.mapError(mapTunnelReadError));
        return { tunnels: list.map(formatTunnelWire) };
      }),
    )
    .handle("getNodeTunnel", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const manager = yield* PairedNodeResourceTunnelManager;
        const status = yield* manager
          .get({
            nodeId: params.nodeId,
            runId: params.runId,
            ownerUserId: query.ownerUserId,
          })
          .pipe(Effect.mapError(mapTunnelReadError));
        return { tunnel: formatTunnelWire(status) };
      }),
    )
    .handle("rotateNodeTunnelKeys", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const manager = yield* PairedNodeResourceTunnelManager;
        const rotated = yield* manager
          .rotateKeys({
            nodeId: params.nodeId,
            runId: params.runId,
            ownerUserId: query.ownerUserId,
          })
          .pipe(Effect.mapError(mapTunnelRotateError));
        return { tunnel: formatTunnelWire(rotated) };
      }),
    )
    .handle("closeNodeTunnel", ({ params, query }) =>
      Effect.gen(function* () {
        yield* requireServiceKey;
        const manager = yield* PairedNodeResourceTunnelManager;
        const outcome = yield* manager
          .close({
            nodeId: params.nodeId,
            runId: params.runId,
            ownerUserId: query.ownerUserId,
          })
          .pipe(Effect.mapError(mapTunnelReadError));
        return {
          runId: params.runId,
          nodeId: params.nodeId,
          closed: outcome.closed,
          pending: outcome.pending,
        };
      }),
    ),
).pipe(
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "nodes">>(),
  Layer.satisfiesErrorType<never>(),
);
