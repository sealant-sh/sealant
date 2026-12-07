import { Effect, Layer } from "effect";

import type { ComputeNodeTunnel } from "../../schema.js";
import {
  ComputeNodeTunnelRepoInvariantError,
  ComputeNodeTunnelsRepo,
  type ComputeNodeTunnelsRepoService,
} from "./service.js";

/** In-memory `ComputeNodeTunnelsRepo` matching the Postgres repository's state invariants. */
export const makeMemory: Effect.Effect<ComputeNodeTunnelsRepo["Service"]> = Effect.sync(() => {
  const rows = new Map<string, ComputeNodeTunnel>();

  return {
    createPreparing: (input) =>
      Effect.suspend(() => {
        if (rows.has(input.runId)) {
          return Effect.fail(
            new ComputeNodeTunnelRepoInvariantError({
              operation: "createPreparing",
              message: `Tunnel row for run '${input.runId}' already exists.`,
            }),
          );
        }
        for (const existing of rows.values()) {
          if (
            existing.state !== "closed" &&
            existing.nodeId === input.nodeId &&
            existing.streamId === input.streamId
          ) {
            return Effect.fail(
              new ComputeNodeTunnelRepoInvariantError({
                operation: "createPreparing",
                message: `StreamId ${String(input.streamId)} is already in use on node '${input.nodeId}'.`,
              }),
            );
          }
        }
        const row: ComputeNodeTunnel = {
          runId: input.runId,
          nodeId: input.nodeId,
          ownerUserId: input.ownerUserId,
          workspaceId: input.workspaceId,
          reservationId: input.reservationId,
          streamId: input.streamId,
          keyGeneration: input.keyGeneration,
          reachSubnet: input.reachSubnet,
          aliasesJson: [...input.aliases],
          gatewayHost: input.gatewayHost,
          gatewayPort: input.gatewayPort,
          gatewayPublicKey: input.gatewayPublicKey,
          clientPublicKey: input.clientPublicKey,
          sealedKeys: input.sealedKeys,
          pendingKeyGeneration: null,
          pendingGatewayPublicKey: null,
          pendingClientPublicKey: null,
          pendingSealedKeys: null,
          state: "preparing",
          gatewayRemovedAt: null,
          peerTornDownAt: null,
          createdAt: input.now,
          rotatedAt: null,
          closedAt: null,
          updatedAt: input.now,
        };
        rows.set(input.runId, row);
        return Effect.succeed(row);
      }),

    updatePreparingEndpoint: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (existing === undefined || existing.state !== "preparing") return null;
        const updated: ComputeNodeTunnel = {
          ...existing,
          reachSubnet: input.reachSubnet,
          aliasesJson: [...input.aliases],
          gatewayHost: input.gatewayHost,
          gatewayPort: input.gatewayPort,
          sealedKeys: input.sealedKeys,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    commitPrepared: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (existing === undefined || existing.state !== "preparing") return null;
        const updated: ComputeNodeTunnel = {
          ...existing,
          state: "active",
          reachSubnet: input.reachSubnet,
          aliasesJson: [...input.aliases],
          gatewayHost: input.gatewayHost,
          gatewayPort: input.gatewayPort,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    updateActiveConfig: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (existing === undefined || existing.state !== "active") return null;
        const updated: ComputeNodeTunnel = {
          ...existing,
          aliasesJson: [...input.aliases],
          gatewayHost: input.gatewayHost,
          gatewayPort: input.gatewayPort,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    abortPrepare: (runId) =>
      Effect.sync(() => {
        const existing = rows.get(runId);
        if (existing === undefined || existing.state !== "preparing") return false;
        rows.delete(runId);
        return true;
      }),

    getByRunId: (runId) => Effect.sync(() => rows.get(runId)),

    listActiveForNode: (input) =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter(
            (row) =>
              row.nodeId === input.nodeId &&
              row.ownerUserId === input.ownerUserId &&
              row.state === "active",
          )
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),

    listActiveForWorkspace: (workspaceId) =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter((row) => row.workspaceId === workspaceId && row.state === "active")
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),

    listAllActive: () =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter((row) => row.state === "active")
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),

    listAllPreparing: () =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter((row) => row.state === "preparing")
          .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()),
      ),

    listTeardownPendingForNode: (nodeId) =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter((row) => row.nodeId === nodeId && row.state === "teardown_pending")
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
      ),

    listAllTeardownPending: () =>
      Effect.sync(() =>
        Array.from(rows.values())
          .filter((row) => row.state === "teardown_pending")
          .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime()),
      ),

    stagePendingRotation: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (
          existing === undefined ||
          existing.nodeId !== input.nodeId ||
          existing.ownerUserId !== input.ownerUserId ||
          existing.state !== "active"
        ) {
          return null;
        }
        if (existing.pendingKeyGeneration !== null) {
          return existing;
        }
        if (existing.keyGeneration !== input.expectedKeyGeneration) {
          return null;
        }
        const updated: ComputeNodeTunnel = {
          ...existing,
          pendingKeyGeneration: input.pendingKeyGeneration,
          pendingGatewayPublicKey: input.pendingGatewayPublicKey,
          pendingClientPublicKey: input.pendingClientPublicKey,
          pendingSealedKeys: input.pendingSealedKeys,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    commitPendingRotation: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (
          existing === undefined ||
          existing.state !== "active" ||
          existing.pendingKeyGeneration !== input.expectedPendingKeyGeneration ||
          existing.pendingGatewayPublicKey === null ||
          existing.pendingClientPublicKey === null ||
          existing.pendingSealedKeys === null
        ) {
          return null;
        }
        const updated: ComputeNodeTunnel = {
          ...existing,
          keyGeneration: existing.pendingKeyGeneration,
          gatewayPublicKey: existing.pendingGatewayPublicKey,
          clientPublicKey: existing.pendingClientPublicKey,
          sealedKeys: existing.pendingSealedKeys,
          pendingKeyGeneration: null,
          pendingGatewayPublicKey: null,
          pendingClientPublicKey: null,
          pendingSealedKeys: null,
          rotatedAt: input.now,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    markTeardownPending: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (
          existing === undefined ||
          existing.nodeId !== input.nodeId ||
          existing.ownerUserId !== input.ownerUserId ||
          existing.state === "closed"
        ) {
          return null;
        }
        const updated: ComputeNodeTunnel = {
          ...existing,
          state: "teardown_pending",
          pendingKeyGeneration: null,
          pendingGatewayPublicKey: null,
          pendingClientPublicKey: null,
          pendingSealedKeys: null,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    markGatewayRemoved: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (existing === undefined || existing.state === "closed") return null;
        const gatewayRemovedAt = existing.gatewayRemovedAt ?? input.now;
        const isClosed = existing.peerTornDownAt !== null;
        const updated: ComputeNodeTunnel = {
          ...existing,
          gatewayRemovedAt,
          state: isClosed ? "closed" : "teardown_pending",
          closedAt: isClosed ? (existing.closedAt ?? input.now) : existing.closedAt,
          pendingKeyGeneration: null,
          pendingGatewayPublicKey: null,
          pendingClientPublicKey: null,
          pendingSealedKeys: null,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    markPeerTornDown: (input) =>
      Effect.sync(() => {
        const existing = rows.get(input.runId);
        if (existing === undefined || existing.state === "closed") return null;
        const peerTornDownAt = existing.peerTornDownAt ?? input.now;
        const isClosed = existing.gatewayRemovedAt !== null;
        const updated: ComputeNodeTunnel = {
          ...existing,
          peerTornDownAt,
          state: isClosed ? "closed" : "teardown_pending",
          closedAt: isClosed ? (existing.closedAt ?? input.now) : existing.closedAt,
          pendingKeyGeneration: null,
          pendingGatewayPublicKey: null,
          pendingClientPublicKey: null,
          pendingSealedKeys: null,
          updatedAt: input.now,
        };
        rows.set(input.runId, updated);
        return updated;
      }),

    markNodeRevoked: (input) =>
      Effect.sync(() => {
        const affected: Array<ComputeNodeTunnel> = [];
        for (const [runId, row] of rows) {
          if (row.nodeId === input.nodeId && row.state !== "closed") {
            const peerTornDownAt = row.peerTornDownAt ?? input.now;
            const isClosed = row.gatewayRemovedAt !== null;
            const updated: ComputeNodeTunnel = {
              ...row,
              peerTornDownAt,
              state: isClosed ? "closed" : "teardown_pending",
              closedAt: isClosed ? (row.closedAt ?? input.now) : row.closedAt,
              pendingKeyGeneration: null,
              pendingGatewayPublicKey: null,
              pendingClientPublicKey: null,
              pendingSealedKeys: null,
              updatedAt: input.now,
            };
            rows.set(runId, updated);
            affected.push(updated);
          }
        }
        return affected;
      }),
  } satisfies ComputeNodeTunnelsRepoService;
});

export const layer: Layer.Layer<ComputeNodeTunnelsRepo> = Layer.effect(
  ComputeNodeTunnelsRepo,
  makeMemory,
);
