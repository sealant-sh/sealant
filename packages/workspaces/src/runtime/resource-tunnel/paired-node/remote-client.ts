import { ComputeNodeTunnelsRepo } from "@sealant/db";
import { Clock, Effect, Layer, Option, Redacted, Schema } from "effect";

import {
  INTERNAL_NODE_BRIDGE_HEADER,
  NodeNotFoundError,
  NodePairingService,
  NodeWssHub,
} from "../../../nodes/index.js";
import { tunnelRowToStatus } from "./custody.js";
import {
  PairedNodeResourceTunnelError,
  PairedNodeResourceTunnelManager,
  type PairedNodeResourceTunnelManagerService,
  type PairedNodeResourceTunnelStatus,
} from "./service.js";

const remoteTunnelStatusSchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  ownerUserId: Schema.NonEmptyString,
  streamId: Schema.Int,
  keyGeneration: Schema.Int,
  reachSubnet: Schema.NonEmptyString,
  aliases: Schema.Array(Schema.String),
  gatewayPublicKey: Schema.NonEmptyString,
  clientPublicKey: Schema.NonEmptyString,
  tunnelCidr: Schema.NonEmptyString,
  gatewayIp: Schema.NonEmptyString,
  clientIp: Schema.NonEmptyString,
  dnsIp: Schema.NonEmptyString,
  mtu: Schema.Int,
  attached: Schema.Boolean,
  createdAt: Schema.String,
  rotatedAt: Schema.NullOr(Schema.String),
});

const remoteRotateResponseSchema = Schema.Struct({
  tunnel: remoteTunnelStatusSchema,
});
const decodeRotateResponse = Schema.decodeUnknownOption(remoteRotateResponseSchema);

const remoteCloseResponseSchema = Schema.Struct({
  closed: Schema.Boolean,
  pending: Schema.Boolean,
});
const decodeCloseResponse = Schema.decodeUnknownOption(remoteCloseResponseSchema);

const remoteRefreshResponseSchema = Schema.Struct({
  refreshed: Schema.Int,
});
const decodeRefreshResponse = Schema.decodeUnknownOption(remoteRefreshResponseSchema);

const remoteErrorSchema = Schema.Struct({
  code: Schema.optionalKey(Schema.String),
});
const decodeRemoteError = Schema.decodeUnknownOption(remoteErrorSchema);

const readJsonSafe = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch {
    return undefined;
  }
};

export interface RemotePairedNodeTunnelClientOptions {
  /** Base URL of the worker's internal HTTP server (e.g. `SEALANT_WORKER_IMAGE_SOURCE_URL`). */
  readonly baseUrl: string;
  /** Dedicated shared secret matching `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN`. */
  readonly internalToken: Redacted.Redacted;
}

const mapRemoteFailure = (status: number, body: unknown): PairedNodeResourceTunnelError => {
  const parsed = decodeRemoteError(body);
  const code = Option.isSome(parsed) ? parsed.value.code : undefined;
  if (status === 403 || code === "unauthorized") {
    return new PairedNodeResourceTunnelError({
      code: "unauthorized",
      message: "Compute node is not owned by the acting owner or is revoked.",
    });
  }
  if (status === 404 || code === "not-found") {
    return new PairedNodeResourceTunnelError({
      code: "not-found",
      message: "No active resource tunnel found for this run.",
    });
  }
  if (status === 503 || code === "offline") {
    return new PairedNodeResourceTunnelError({
      code: "offline",
      message: "Compute node or resource gateway worker is offline.",
    });
  }
  if (status === 400 || code === "invalid-policy") {
    return new PairedNodeResourceTunnelError({
      code: "invalid-policy",
      message: "Resource tunnel request violated network policy.",
    });
  }
  return new PairedNodeResourceTunnelError({
    code: "configure-failed",
    message: "Failed to coordinate paired-node resource tunnel operation with worker.",
  });
};

/**
 * Cross-process API-side `PairedNodeResourceTunnelManager` facade:
 * - Reads (`get`, `listForNode`) directly from authoritative Postgres (`ComputeNodeTunnelsRepo`)
 *   and checks live tunnel stream attachment on the API's own `NodeWssHub`.
 * - Mutations (`rotateKeys`, `close`) forward over authenticated internal HTTP
 *   (`x-sealant-internal-token`) to the authoritative worker process that owns the server-side
 *   Docker WireGuard gateway and `ResourceTunnelCarrier`.
 * - `revokeNode` marks all rows closed in Postgres immediately (Postgres `NOTIFY
 *   compute_node.revoked` + WSS `4001` simultaneously tear down the worker's carrier & gateway).
 */
export const makeRemoteApiTunnelManager = (
  options: RemotePairedNodeTunnelClientOptions,
): Effect.Effect<
  PairedNodeResourceTunnelManager["Service"],
  never,
  ComputeNodeTunnelsRepo | NodePairingService | NodeWssHub
> =>
  Effect.gen(function* () {
    const tunnelsRepo = yield* ComputeNodeTunnelsRepo;
    const pairing = yield* NodePairingService;
    const hub = yield* NodeWssHub;
    const clock = yield* Clock.Clock;
    const base = options.baseUrl.replace(/\/+$/, "");

    const authHeaders = (): Record<string, string> => ({
      [INTERNAL_NODE_BRIDGE_HEADER]: Redacted.value(options.internalToken),
    });

    const assertOwner = (nodeId: string, ownerUserId: string) =>
      pairing.assertNodeOwner({ nodeId, ownerUserId }).pipe(
        Effect.asVoid,
        Effect.mapError((error) =>
          error instanceof NodeNotFoundError
            ? new PairedNodeResourceTunnelError({
                code: "unauthorized",
                message: "Compute node is not owned by the acting owner or is revoked.",
              })
            : new PairedNodeResourceTunnelError({
                code: "storage-failed",
                message: "Failed to verify compute node ownership.",
              }),
        ),
      );

    return PairedNodeResourceTunnelManager.of({
      prepare: () =>
        Effect.fail(
          new PairedNodeResourceTunnelError({
            code: "gateway-failed",
            message: "Paired-node resource tunnels are prepared by the worker runtime.",
          }),
        ),

      get: (input) =>
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const row = yield* tunnelsRepo.getByRunId(input.runId).pipe(
            Effect.mapError(
              () =>
                new PairedNodeResourceTunnelError({
                  code: "storage-failed",
                  message: "Failed to read paired-node resource tunnel.",
                }),
            ),
          );
          if (
            row === undefined ||
            row.state !== "active" ||
            row.nodeId !== input.nodeId ||
            row.ownerUserId !== input.ownerUserId
          ) {
            return yield* new PairedNodeResourceTunnelError({
              code: "not-found",
              message: `No active resource tunnel found for run '${input.runId}'.`,
            });
          }
          const attached = yield* hub.isResourceTunnelAttached(row.nodeId, row.streamId);
          return tunnelRowToStatus(row, attached);
        }),

      listForNode: (input) =>
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const rows = yield* tunnelsRepo
            .listActiveForNode({ nodeId: input.nodeId, ownerUserId: input.ownerUserId })
            .pipe(
              Effect.mapError(
                () =>
                  new PairedNodeResourceTunnelError({
                    code: "storage-failed",
                    message: "Failed to list paired-node resource tunnels.",
                  }),
              ),
            );
          return yield* Effect.forEach(rows, (row) =>
            Effect.map(hub.isResourceTunnelAttached(row.nodeId, row.streamId), (attached) =>
              tunnelRowToStatus(row, attached),
            ),
          );
        }),

      rotateKeys: (input) =>
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(
                `${base}/internal/nodes/${encodeURIComponent(input.nodeId)}/tunnels/${encodeURIComponent(input.runId)}/rotate`,
                {
                  method: "POST",
                  headers: {
                    ...authHeaders(),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ ownerUserId: input.ownerUserId }),
                  redirect: "error",
                  signal,
                },
              ),
            catch: () =>
              new PairedNodeResourceTunnelError({
                code: "offline",
                message: "Resource gateway worker is unreachable.",
              }),
          });
          const body = yield* Effect.promise(() => readJsonSafe(response));
          if (!response.ok) {
            return yield* mapRemoteFailure(response.status, body);
          }
          const decoded = decodeRotateResponse(body);
          if (Option.isNone(decoded)) {
            return yield* new PairedNodeResourceTunnelError({
              code: "configure-failed",
              message: "Worker returned a malformed resource tunnel rotation response.",
            });
          }
          const t = decoded.value.tunnel;
          const attached = yield* hub.isResourceTunnelAttached(t.nodeId, t.streamId);
          const status: PairedNodeResourceTunnelStatus = {
            runId: t.runId,
            nodeId: t.nodeId,
            ownerUserId: t.ownerUserId,
            streamId: t.streamId,
            keyGeneration: t.keyGeneration,
            reachSubnet: t.reachSubnet,
            aliases: t.aliases,
            gatewayPublicKey: t.gatewayPublicKey,
            clientPublicKey: t.clientPublicKey,
            tunnelCidr: t.tunnelCidr,
            gatewayIp: t.gatewayIp,
            clientIp: t.clientIp,
            dnsIp: t.dnsIp,
            mtu: t.mtu,
            attached,
            createdAt: new Date(t.createdAt),
            rotatedAt: t.rotatedAt === null ? null : new Date(t.rotatedAt),
          };
          return status;
        }),

      close: (input) =>
        Effect.gen(function* () {
          yield* assertOwner(input.nodeId, input.ownerUserId);
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(
                `${base}/internal/nodes/${encodeURIComponent(input.nodeId)}/tunnels/${encodeURIComponent(input.runId)}`,
                {
                  method: "DELETE",
                  headers: {
                    ...authHeaders(),
                    "content-type": "application/json",
                  },
                  body: JSON.stringify({ ownerUserId: input.ownerUserId }),
                  redirect: "error",
                  signal,
                },
              ),
            catch: () =>
              new PairedNodeResourceTunnelError({
                code: "offline",
                message: "Resource gateway worker is unreachable.",
              }),
          });
          const body = yield* Effect.promise(() => readJsonSafe(response));
          if (!response.ok) {
            return yield* mapRemoteFailure(response.status, body);
          }
          const decoded = decodeCloseResponse(body);
          if (Option.isNone(decoded)) {
            return yield* new PairedNodeResourceTunnelError({
              code: "configure-failed",
              message: "Worker returned a malformed resource tunnel close response.",
            });
          }
          return {
            closed: decoded.value.closed,
            pending: decoded.value.pending,
          };
        }),

      revokeNode: (nodeId) =>
        Effect.gen(function* () {
          const now = new Date(yield* clock.currentTimeMillis);
          const affected = yield* tunnelsRepo
            .markNodeRevoked({ nodeId, now })
            .pipe(Effect.catch(() => Effect.succeed([] as const)));
          // Best-effort immediate wake of the worker so it removes server-side Docker gateways
          // without waiting for its next reconcile sweep. If the worker is temporarily down,
          // rows remain in `teardown_pending` (with `gatewayRemovedAt = null`) until it recovers.
          yield* Effect.tryPromise({
            try: (signal) =>
              fetch(`${base}/internal/nodes/${encodeURIComponent(nodeId)}/tunnels/revoke`, {
                method: "POST",
                headers: authHeaders(),
                redirect: "error",
                signal,
              }),
            catch: () => undefined,
          }).pipe(Effect.asVoid, Effect.ignore);
          return affected.length;
        }),

      refreshWorkspaceLinks: (workspaceId) =>
        Effect.gen(function* () {
          const response = yield* Effect.tryPromise({
            try: (signal) =>
              fetch(`${base}/internal/nodes/tunnels/refresh-links`, {
                method: "POST",
                headers: {
                  ...authHeaders(),
                  "content-type": "application/json",
                },
                body: JSON.stringify({ workspaceId }),
                redirect: "error",
                signal,
              }),
            catch: () => undefined,
          }).pipe(Effect.catch(() => Effect.succeed(undefined)));
          if (response === undefined || !response.ok) return 0;
          const body = yield* Effect.promise(() => readJsonSafe(response));
          const decoded = decodeRefreshResponse(body);
          return Option.isSome(decoded) ? decoded.value.refreshed : 0;
        }),

      reconcile: () => Effect.void,
    } satisfies PairedNodeResourceTunnelManagerService);
  });

export const remoteApiTunnelManagerLayer = (
  options: RemotePairedNodeTunnelClientOptions,
): Layer.Layer<
  PairedNodeResourceTunnelManager,
  never,
  ComputeNodeTunnelsRepo | NodePairingService | NodeWssHub
> => Layer.effect(PairedNodeResourceTunnelManager, makeRemoteApiTunnelManager(options));
