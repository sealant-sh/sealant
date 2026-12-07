import { and, eq, ne, or } from "drizzle-orm";
import { Effect } from "effect";

import type { SealantDB } from "../../client/service.js";
import {
  computeNodeTunnels,
  type ComputeNodeTunnel,
  type NewComputeNodeTunnel,
} from "../../schema.js";
import {
  ComputeNodeTunnelRepoInvariantError,
  PAIRED_NODE_GATEWAY_PORTS,
  PAIRED_NODE_PREPARE_LEASE_MS,
  type CreatePreparingComputeNodeTunnelInput,
} from "./service.js";

/**
 * Inserts a new `preparing` paired-node tunnel row inside a transaction, allocating a
 * collision-free host UDP port from `PAIRED_NODE_GATEWAY_PORTS` scoped by `gatewayHostId` when
 * `input.gatewayPort` is omitted (matching Boat's unique-index arbitration loop).
 */
export const createPreparingTunnel = (
  db: SealantDB["Service"],
  input: CreatePreparingComputeNodeTunnelInput,
): Effect.Effect<ComputeNodeTunnel, unknown> =>
  db.transaction((tx) =>
    Effect.gen(function* () {
      const gatewayHostId = input.gatewayHostId ?? "default";
      const prepareLeaseUntil =
        input.prepareLeaseUntil ?? new Date(input.now.getTime() + PAIRED_NODE_PREPARE_LEASE_MS);

      const buildRow = (gatewayPort: number): NewComputeNodeTunnel => ({
        runId: input.runId,
        nodeId: input.nodeId,
        ownerUserId: input.ownerUserId,
        workspaceId: input.workspaceId,
        reservationId: input.reservationId,
        streamId: input.streamId,
        keyGeneration: input.keyGeneration,
        reachSubnet: input.reachSubnet,
        aliasesJson: [...input.aliases],
        peerAckedAliasesJson: null,
        gatewayHostId,
        gatewayHost: input.gatewayHost,
        gatewayPort,
        gatewayPublicKey: input.gatewayPublicKey,
        clientPublicKey: input.clientPublicKey,
        sealedKeys: input.sealedKeys,
        pendingKeyGeneration: null,
        pendingGatewayPublicKey: null,
        pendingClientPublicKey: null,
        pendingSealedKeys: null,
        state: "preparing",
        prepareLeaseUntil,
        gatewayRemovedAt: null,
        peerTornDownAt: null,
        createdAt: input.now,
        rotatedAt: null,
        closedAt: null,
        updatedAt: input.now,
      });

      if (input.gatewayPort !== undefined) {
        const [row] = yield* tx
          .insert(computeNodeTunnels)
          .values(buildRow(input.gatewayPort))
          .returning();
        if (row === undefined) {
          return yield* new ComputeNodeTunnelRepoInvariantError({
            operation: "createPreparing",
            message: "Failed to insert preparing compute node tunnel row.",
          });
        }
        return row;
      }

      const taken = new Set(
        (yield* tx
          .select({ gatewayPort: computeNodeTunnels.gatewayPort })
          .from(computeNodeTunnels)
          .where(
            and(
              eq(computeNodeTunnels.gatewayHostId, gatewayHostId),
              ne(computeNodeTunnels.state, "closed"),
            ),
          )).map((held) => held.gatewayPort),
      );

      for (
        let candidatePort = PAIRED_NODE_GATEWAY_PORTS.first;
        candidatePort <= PAIRED_NODE_GATEWAY_PORTS.last;
        candidatePort += 1
      ) {
        if (taken.has(candidatePort)) continue;
        const [inserted] = yield* tx
          .insert(computeNodeTunnels)
          .values(buildRow(candidatePort))
          .onConflictDoNothing()
          .returning();
        if (inserted !== undefined) {
          return inserted;
        }
        const [runConflict] = yield* tx
          .select({ runId: computeNodeTunnels.runId })
          .from(computeNodeTunnels)
          .where(
            or(
              eq(computeNodeTunnels.runId, input.runId),
              eq(computeNodeTunnels.reservationId, input.reservationId),
              and(
                eq(computeNodeTunnels.nodeId, input.nodeId),
                eq(computeNodeTunnels.streamId, input.streamId),
                ne(computeNodeTunnels.state, "closed"),
              ),
            ),
          )
          .limit(1);
        if (runConflict !== undefined) {
          return yield* new ComputeNodeTunnelRepoInvariantError({
            operation: "createPreparing",
            message: `Tunnel run '${input.runId}' or streamId ${String(input.streamId)} is already active.`,
          });
        }
      }

      return yield* new ComputeNodeTunnelRepoInvariantError({
        operation: "createPreparing",
        message: `No free paired-node gateway UDP ports remain on host '${gatewayHostId}'.`,
      });
    }),
  );
