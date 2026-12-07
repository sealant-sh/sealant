import { and, desc, eq, isNull, ne } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { computeNodeTunnels, type NewComputeNodeTunnel } from "../../schema.js";
import {
  ComputeNodeTunnelRepoInvariantError,
  ComputeNodeTunnelRepoUnexpectedError,
  ComputeNodeTunnelsRepo,
  type ComputeNodeTunnelRepoError,
  type ComputeNodeTunnelRepoOperation,
  type ComputeNodeTunnelsRepoService,
} from "./service.js";

const withRepoError = <A, E>(
  operation: ComputeNodeTunnelRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, ComputeNodeTunnelRepoError> =>
  effect.pipe(
    Effect.mapError((cause) => {
      if (
        cause instanceof ComputeNodeTunnelRepoInvariantError ||
        cause instanceof ComputeNodeTunnelRepoUnexpectedError
      ) {
        return cause;
      }
      return new ComputeNodeTunnelRepoUnexpectedError({
        operation,
        message: cause instanceof Error ? cause.message : `${operation} failed.`,
        cause,
      });
    }),
  );

export const make: Effect.Effect<ComputeNodeTunnelsRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createPreparing: (input) =>
        withRepoError(
          "createPreparing",
          Effect.gen(function* () {
            const [row] = yield* db
              .insert(computeNodeTunnels)
              .values({
                runId: input.runId,
                nodeId: input.nodeId,
                ownerUserId: input.ownerUserId,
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
                createdAt: input.now,
                rotatedAt: null,
                closedAt: null,
                updatedAt: input.now,
              } satisfies NewComputeNodeTunnel)
              .returning();
            if (row === undefined) {
              return yield* new ComputeNodeTunnelRepoInvariantError({
                operation: "createPreparing",
                message: "Failed to insert preparing compute node tunnel row.",
              });
            }
            return row;
          }),
        ),

      commitPrepared: (input) =>
        withRepoError(
          "commitPrepared",
          Effect.map(
            db
              .update(computeNodeTunnels)
              .set({
                state: "active",
                reachSubnet: input.reachSubnet,
                aliasesJson: [...input.aliases],
                gatewayHost: input.gatewayHost,
                gatewayPort: input.gatewayPort,
                updatedAt: input.now,
              })
              .where(
                and(
                  eq(computeNodeTunnels.runId, input.runId),
                  eq(computeNodeTunnels.state, "preparing"),
                ),
              )
              .returning(),
            ([row]) => row ?? null,
          ),
        ),

      updateActiveConfig: (input) =>
        withRepoError(
          "updateActiveConfig",
          Effect.map(
            db
              .update(computeNodeTunnels)
              .set({
                aliasesJson: [...input.aliases],
                gatewayHost: input.gatewayHost,
                gatewayPort: input.gatewayPort,
                updatedAt: input.now,
              })
              .where(
                and(
                  eq(computeNodeTunnels.runId, input.runId),
                  eq(computeNodeTunnels.state, "active"),
                ),
              )
              .returning(),
            ([row]) => row ?? null,
          ),
        ),

      abortPrepare: (runId) =>
        withRepoError(
          "abortPrepare",
          Effect.map(
            db
              .delete(computeNodeTunnels)
              .where(
                and(eq(computeNodeTunnels.runId, runId), eq(computeNodeTunnels.state, "preparing")),
              )
              .returning({ runId: computeNodeTunnels.runId }),
            (rows) => rows.length > 0,
          ),
        ),

      getByRunId: (runId) =>
        withRepoError(
          "getByRunId",
          Effect.map(
            db
              .select()
              .from(computeNodeTunnels)
              .where(eq(computeNodeTunnels.runId, runId))
              .limit(1),
            ([row]) => row,
          ),
        ),

      listActiveForNode: (input) =>
        withRepoError(
          "listActiveForNode",
          db
            .select()
            .from(computeNodeTunnels)
            .where(
              and(
                eq(computeNodeTunnels.nodeId, input.nodeId),
                eq(computeNodeTunnels.ownerUserId, input.ownerUserId),
                eq(computeNodeTunnels.state, "active"),
              ),
            )
            .orderBy(desc(computeNodeTunnels.createdAt)),
        ),

      listAllActive: () =>
        withRepoError(
          "listAllActive",
          db
            .select()
            .from(computeNodeTunnels)
            .where(eq(computeNodeTunnels.state, "active"))
            .orderBy(desc(computeNodeTunnels.createdAt)),
        ),

      listTeardownPendingForNode: (nodeId) =>
        withRepoError(
          "listTeardownPendingForNode",
          db
            .select()
            .from(computeNodeTunnels)
            .where(
              and(
                eq(computeNodeTunnels.nodeId, nodeId),
                eq(computeNodeTunnels.state, "teardown_pending"),
              ),
            )
            .orderBy(desc(computeNodeTunnels.updatedAt)),
        ),

      listAllTeardownPending: () =>
        withRepoError(
          "listAllTeardownPending",
          db
            .select()
            .from(computeNodeTunnels)
            .where(eq(computeNodeTunnels.state, "teardown_pending"))
            .orderBy(desc(computeNodeTunnels.updatedAt)),
        ),

      stagePendingRotation: (input) =>
        withRepoError(
          "stagePendingRotation",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [staged] = yield* tx
                .update(computeNodeTunnels)
                .set({
                  pendingKeyGeneration: input.pendingKeyGeneration,
                  pendingGatewayPublicKey: input.pendingGatewayPublicKey,
                  pendingClientPublicKey: input.pendingClientPublicKey,
                  pendingSealedKeys: input.pendingSealedKeys,
                  updatedAt: input.now,
                })
                .where(
                  and(
                    eq(computeNodeTunnels.runId, input.runId),
                    eq(computeNodeTunnels.nodeId, input.nodeId),
                    eq(computeNodeTunnels.ownerUserId, input.ownerUserId),
                    eq(computeNodeTunnels.state, "active"),
                    eq(computeNodeTunnels.keyGeneration, input.expectedKeyGeneration),
                    isNull(computeNodeTunnels.pendingKeyGeneration),
                  ),
                )
                .returning();
              if (staged !== undefined) return staged;

              // Idempotent retry: if a pending rotation is already staged, return it unchanged.
              const [existing] = yield* tx
                .select()
                .from(computeNodeTunnels)
                .where(
                  and(
                    eq(computeNodeTunnels.runId, input.runId),
                    eq(computeNodeTunnels.nodeId, input.nodeId),
                    eq(computeNodeTunnels.ownerUserId, input.ownerUserId),
                    eq(computeNodeTunnels.state, "active"),
                  ),
                )
                .limit(1);
              return existing !== undefined && existing.pendingKeyGeneration !== null
                ? existing
                : null;
            }),
          ),
        ),

      commitPendingRotation: (input) =>
        withRepoError(
          "commitPendingRotation",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [current] = yield* tx
                .select()
                .from(computeNodeTunnels)
                .where(
                  and(
                    eq(computeNodeTunnels.runId, input.runId),
                    eq(computeNodeTunnels.state, "active"),
                    eq(computeNodeTunnels.pendingKeyGeneration, input.expectedPendingKeyGeneration),
                  ),
                )
                .limit(1);
              if (
                current === undefined ||
                current.pendingKeyGeneration === null ||
                current.pendingGatewayPublicKey === null ||
                current.pendingClientPublicKey === null ||
                current.pendingSealedKeys === null
              ) {
                return null;
              }
              const [committed] = yield* tx
                .update(computeNodeTunnels)
                .set({
                  keyGeneration: current.pendingKeyGeneration,
                  gatewayPublicKey: current.pendingGatewayPublicKey,
                  clientPublicKey: current.pendingClientPublicKey,
                  sealedKeys: current.pendingSealedKeys,
                  pendingKeyGeneration: null,
                  pendingGatewayPublicKey: null,
                  pendingClientPublicKey: null,
                  pendingSealedKeys: null,
                  rotatedAt: input.now,
                  updatedAt: input.now,
                })
                .where(
                  and(
                    eq(computeNodeTunnels.runId, input.runId),
                    eq(computeNodeTunnels.state, "active"),
                    eq(computeNodeTunnels.pendingKeyGeneration, input.expectedPendingKeyGeneration),
                  ),
                )
                .returning();
              return committed ?? null;
            }),
          ),
        ),

      markTeardownPending: (input) =>
        withRepoError(
          "markTeardownPending",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [updated] = yield* tx
                .update(computeNodeTunnels)
                .set({
                  state: "teardown_pending",
                  pendingKeyGeneration: null,
                  pendingGatewayPublicKey: null,
                  pendingClientPublicKey: null,
                  pendingSealedKeys: null,
                  updatedAt: input.now,
                })
                .where(
                  and(
                    eq(computeNodeTunnels.runId, input.runId),
                    eq(computeNodeTunnels.nodeId, input.nodeId),
                    eq(computeNodeTunnels.ownerUserId, input.ownerUserId),
                    ne(computeNodeTunnels.state, "closed"),
                  ),
                )
                .returning();
              return updated ?? null;
            }),
          ),
        ),

      markClosed: (input) =>
        withRepoError(
          "markClosed",
          Effect.map(
            db
              .update(computeNodeTunnels)
              .set({
                state: "closed",
                pendingKeyGeneration: null,
                pendingGatewayPublicKey: null,
                pendingClientPublicKey: null,
                pendingSealedKeys: null,
                closedAt: input.now,
                updatedAt: input.now,
              })
              .where(
                and(
                  eq(computeNodeTunnels.runId, input.runId),
                  ne(computeNodeTunnels.state, "closed"),
                ),
              )
              .returning(),
            ([row]) => row ?? null,
          ),
        ),

      markNodeRevoked: (input) =>
        withRepoError(
          "markNodeRevoked",
          Effect.map(
            db
              .update(computeNodeTunnels)
              .set({
                state: "closed",
                pendingKeyGeneration: null,
                pendingGatewayPublicKey: null,
                pendingClientPublicKey: null,
                pendingSealedKeys: null,
                closedAt: input.now,
                updatedAt: input.now,
              })
              .where(
                and(
                  eq(computeNodeTunnels.nodeId, input.nodeId),
                  ne(computeNodeTunnels.state, "closed"),
                ),
              )
              .returning({ runId: computeNodeTunnels.runId }),
            (rows) => rows.map((row) => row.runId),
          ),
        ),
    } satisfies ComputeNodeTunnelsRepoService;
  },
);

export const layer: Layer.Layer<ComputeNodeTunnelsRepo, never, SealantDB> = Layer.effect(
  ComputeNodeTunnelsRepo,
  make,
);
