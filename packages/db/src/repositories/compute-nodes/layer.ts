import { and, desc, eq, gt, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  computeNodePairings,
  computeNodes,
  computeNodeTokens,
  ociImageBuildJobs,
  workspaceAttempts,
  workspaceRuntimeInstances,
  type NewComputeNode,
  type NewComputeNodePairing,
  type NewComputeNodeToken,
} from "../../schema.js";
import {
  ComputeNodeRepoInvariantError,
  computeNodeRepoOperationSchema,
  ComputeNodeRepoUnexpectedError,
  ComputeNodesRepo,
  type ComputeNodeRepoError,
  type ComputeNodesRepoService,
} from "./service.js";

type ComputeNodeRepoOperation = typeof computeNodeRepoOperationSchema.Type;

const withRepoError = <A, E>(
  operation: ComputeNodeRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, ComputeNodeRepoError> =>
  effect.pipe(
    Effect.mapError((cause) => {
      if (
        cause instanceof ComputeNodeRepoInvariantError ||
        cause instanceof ComputeNodeRepoUnexpectedError
      ) {
        return cause;
      }
      return new ComputeNodeRepoUnexpectedError({
        operation,
        message: cause instanceof Error ? cause.message : `${operation} failed.`,
        cause,
      });
    }),
  );

export const make: Effect.Effect<ComputeNodesRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createPairing: (input) =>
        withRepoError(
          "createPairing",
          Effect.gen(function* () {
            const [pairing] = yield* db
              .insert(computeNodePairings)
              .values({
                id: input.id,
                ownerUserId: input.ownerUserId,
                scope: input.scope ?? "personal",
                organizationId: input.organizationId ?? null,
                name: input.name,
                codeHash: input.codeHash,
                expiresAt: input.expiresAt,
              } satisfies NewComputeNodePairing)
              .returning();
            if (pairing === undefined) {
              return yield* new ComputeNodeRepoInvariantError({
                operation: "createPairing",
                message: "Failed to create compute node pairing.",
              });
            }
            return pairing;
          }),
        ),

      consumePairingAndCreateNode: (input) =>
        withRepoError(
          "consumePairingAndCreateNode",
          db.transaction((tx) =>
            Effect.gen(function* () {
              // Single-statement atomic claim: only one concurrent caller can win when
              // `consumed_at is null`, `revoked_at is null`, and `expires_at > now`.
              const [claimed] = yield* tx
                .update(computeNodePairings)
                .set({ consumedAt: input.now })
                .where(
                  and(
                    eq(computeNodePairings.codeHash, input.codeHash),
                    isNull(computeNodePairings.consumedAt),
                    isNull(computeNodePairings.revokedAt),
                    gt(computeNodePairings.expiresAt, input.now),
                  ),
                )
                .returning();

              if (claimed === undefined) {
                const [existing] = yield* tx
                  .select()
                  .from(computeNodePairings)
                  .where(eq(computeNodePairings.codeHash, input.codeHash))
                  .limit(1);
                if (existing === undefined) {
                  return { outcome: "not-found" as const };
                }
                if (existing.revokedAt !== null) {
                  return { outcome: "revoked" as const };
                }
                if (existing.consumedAt !== null) {
                  return { outcome: "already-used" as const };
                }
                return { outcome: "expired" as const };
              }

              const nodeName =
                input.nameOverride !== undefined && input.nameOverride.trim().length > 0
                  ? input.nameOverride.trim()
                  : claimed.name;

              const [node] = yield* tx
                .insert(computeNodes)
                .values({
                  id: input.nodeId,
                  ownerUserId: claimed.ownerUserId,
                  scope: claimed.scope,
                  organizationId: claimed.organizationId,
                  name: nodeName,
                  status: "offline",
                  capabilitiesJson: null,
                  lastSeenAt: null,
                  revokedAt: null,
                  createdAt: input.now,
                  updatedAt: input.now,
                } satisfies NewComputeNode)
                .returning();

              if (node === undefined) {
                return yield* new ComputeNodeRepoInvariantError({
                  operation: "consumePairingAndCreateNode",
                  message: "Failed to insert paired compute node.",
                });
              }

              const [token] = yield* tx
                .insert(computeNodeTokens)
                .values({
                  id: input.tokenId,
                  nodeId: node.id,
                  ownerUserId: claimed.ownerUserId,
                  tokenHash: input.tokenHash,
                  expiresAt: input.tokenExpiresAt ?? null,
                  revokedAt: null,
                  lastUsedAt: null,
                  createdAt: input.now,
                } satisfies NewComputeNodeToken)
                .returning();

              if (token === undefined) {
                return yield* new ComputeNodeRepoInvariantError({
                  operation: "consumePairingAndCreateNode",
                  message: "Failed to insert compute node token.",
                });
              }

              const [linkedPairing] = yield* tx
                .update(computeNodePairings)
                .set({ nodeId: node.id })
                .where(eq(computeNodePairings.id, claimed.id))
                .returning();

              if (linkedPairing === undefined) {
                return yield* new ComputeNodeRepoInvariantError({
                  operation: "consumePairingAndCreateNode",
                  message: "Failed to link pairing to created compute node.",
                });
              }

              return {
                outcome: "consumed" as const,
                pairing: linkedPairing,
                node,
                token,
              };
            }),
          ),
        ),

      getNodeById: (nodeId) =>
        withRepoError(
          "getNodeById",
          Effect.gen(function* () {
            const [node] = yield* db
              .select()
              .from(computeNodes)
              .where(eq(computeNodes.id, nodeId))
              .limit(1);
            return node;
          }),
        ),

      getNodeForOwner: (input) =>
        withRepoError(
          "getNodeForOwner",
          Effect.gen(function* () {
            const accessCondition =
              input.organizationId != null && input.organizationId.length > 0
                ? or(
                    eq(computeNodes.ownerUserId, input.ownerUserId),
                    and(
                      eq(computeNodes.scope, "organization"),
                      eq(computeNodes.organizationId, input.organizationId),
                    ),
                  )
                : eq(computeNodes.ownerUserId, input.ownerUserId);
            const [node] = yield* db
              .select()
              .from(computeNodes)
              .where(and(eq(computeNodes.id, input.nodeId), accessCondition))
              .limit(1);
            return node;
          }),
        ),

      listNodesForOwner: (ownerUserId, options) =>
        withRepoError(
          "listNodesForOwner",
          Effect.gen(function* () {
            const orgId = options?.organizationId;
            const condition =
              orgId != null && orgId.length > 0
                ? or(
                    eq(computeNodes.ownerUserId, ownerUserId),
                    and(
                      eq(computeNodes.scope, "organization"),
                      eq(computeNodes.organizationId, orgId),
                    ),
                  )
                : eq(computeNodes.ownerUserId, ownerUserId);
            return yield* db
              .select()
              .from(computeNodes)
              .where(condition)
              .orderBy(desc(computeNodes.createdAt))
              .limit(200);
          }),
        ),

      getActiveTokenByHash: (input) =>
        withRepoError(
          "getActiveTokenByHash",
          Effect.gen(function* () {
            const [row] = yield* db
              .select({ token: computeNodeTokens, node: computeNodes })
              .from(computeNodeTokens)
              .innerJoin(computeNodes, eq(computeNodeTokens.nodeId, computeNodes.id))
              .where(
                and(
                  eq(computeNodeTokens.tokenHash, input.tokenHash),
                  isNull(computeNodeTokens.revokedAt),
                  isNull(computeNodes.revokedAt),
                  or(
                    isNull(computeNodeTokens.expiresAt),
                    gt(computeNodeTokens.expiresAt, input.now),
                  ),
                ),
              )
              .limit(1);
            return row;
          }),
        ),

      touchTokenLastUsed: (input) =>
        withRepoError(
          "touchTokenLastUsed",
          db
            .update(computeNodeTokens)
            .set({ lastUsedAt: input.at })
            .where(eq(computeNodeTokens.id, input.tokenId))
            .pipe(Effect.asVoid),
        ),

      markNodeOnline: (input) =>
        withRepoError(
          "markNodeOnline",
          Effect.gen(function* () {
            const [node] = yield* db
              .update(computeNodes)
              .set({
                status: "online",
                lastSeenAt: input.seenAt,
                updatedAt: input.seenAt,
                ...(input.connectionId === undefined
                  ? {}
                  : { activeConnectionId: input.connectionId }),
                ...(input.capabilities === undefined
                  ? {}
                  : { capabilitiesJson: input.capabilities }),
              })
              .where(and(eq(computeNodes.id, input.nodeId), isNull(computeNodes.revokedAt)))
              .returning();
            return node ?? null;
          }),
        ),

      markNodeOffline: (input) =>
        withRepoError(
          "markNodeOffline",
          Effect.gen(function* () {
            const conditions = [
              eq(computeNodes.id, input.nodeId),
              isNull(computeNodes.revokedAt),
              ...(input.expectedConnectionId === undefined
                ? []
                : [eq(computeNodes.activeConnectionId, input.expectedConnectionId)]),
            ];
            const [node] = yield* db
              .update(computeNodes)
              .set({
                status: "offline",
                activeConnectionId: null,
                updatedAt: input.at,
              })
              .where(and(...conditions))
              .returning();
            return node ?? null;
          }),
        ),

      updateNodeCapabilities: (input) =>
        withRepoError(
          "updateNodeCapabilities",
          Effect.gen(function* () {
            const [node] = yield* db
              .update(computeNodes)
              .set({
                capabilitiesJson: input.capabilities,
                lastSeenAt: input.seenAt,
                updatedAt: input.seenAt,
              })
              .where(and(eq(computeNodes.id, input.nodeId), isNull(computeNodes.revokedAt)))
              .returning();
            return node ?? null;
          }),
        ),

      revokeNodeForOwner: (input) =>
        withRepoError(
          "revokeNodeForOwner",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const accessCondition =
                input.organizationId != null && input.organizationId.length > 0
                  ? or(
                      eq(computeNodes.ownerUserId, input.ownerUserId),
                      and(
                        eq(computeNodes.scope, "organization"),
                        eq(computeNodes.organizationId, input.organizationId),
                      ),
                    )
                  : eq(computeNodes.ownerUserId, input.ownerUserId);
              const [node] = yield* tx
                .update(computeNodes)
                .set({
                  status: "revoked",
                  activeConnectionId: null,
                  revokedAt: sql`coalesce(${computeNodes.revokedAt}, ${input.at})`,
                  updatedAt: input.at,
                })
                .where(and(eq(computeNodes.id, input.nodeId), accessCondition))
                .returning();
              if (node === undefined) {
                return null;
              }
              yield* tx
                .update(computeNodeTokens)
                .set({
                  revokedAt: sql`coalesce(${computeNodeTokens.revokedAt}, ${input.at})`,
                })
                .where(eq(computeNodeTokens.nodeId, node.id));
              return node;
            }),
          ),
        ),

      revokeAllNodesForOwner: (input) =>
        withRepoError(
          "revokeAllNodesForOwner",
          db.transaction((tx) =>
            Effect.gen(function* () {
              // 1. Invalidate outstanding pairings FIRST so any concurrent `consumePairingAndCreateNode`
              // either loses on `revoked_at is null` or commits its new node/token before steps 2–3 run.
              yield* tx
                .update(computeNodePairings)
                .set({
                  revokedAt: sql`coalesce(${computeNodePairings.revokedAt}, ${input.at})`,
                })
                .where(
                  and(
                    eq(computeNodePairings.ownerUserId, input.ownerUserId),
                    isNull(computeNodePairings.consumedAt),
                    isNull(computeNodePairings.revokedAt),
                  ),
                );

              // 2. Revoke every node owned by this user (including any just committed above).
              const revoked = yield* tx
                .update(computeNodes)
                .set({
                  status: "revoked",
                  activeConnectionId: null,
                  revokedAt: sql`coalesce(${computeNodes.revokedAt}, ${input.at})`,
                  updatedAt: input.at,
                })
                .where(
                  and(
                    eq(computeNodes.ownerUserId, input.ownerUserId),
                    isNull(computeNodes.revokedAt),
                  ),
                )
                .returning({ id: computeNodes.id });

              // 3. Revoke every active token owned by this user.
              yield* tx
                .update(computeNodeTokens)
                .set({
                  revokedAt: sql`coalesce(${computeNodeTokens.revokedAt}, ${input.at})`,
                })
                .where(
                  and(
                    eq(computeNodeTokens.ownerUserId, input.ownerUserId),
                    isNull(computeNodeTokens.revokedAt),
                  ),
                );

              return revoked.map((row) => row.id);
            }),
          ),
        ),

      isDigestAuthorizedForOwner: (input) =>
        withRepoError(
          "isDigestAuthorizedForOwner",
          Effect.gen(function* () {
            const ownerOrOrgNode =
              input.scope === "organization" &&
              input.nodeId !== undefined &&
              input.organizationId != null &&
              input.organizationId.length > 0
                ? or(
                    eq(workspaceAttempts.ownerUserId, input.ownerUserId),
                    and(
                      sql`${ociImageBuildJobs.requestPayload}->'runtime'->>'nodeId' = ${input.nodeId}`,
                      sql`${ociImageBuildJobs.requestPayload}->'runtime'->>'nodeOrganizationId' = ${input.organizationId}`,
                    ),
                  )
                : eq(workspaceAttempts.ownerUserId, input.ownerUserId);
            const [row] = yield* db
              .select({ id: ociImageBuildJobs.id })
              .from(ociImageBuildJobs)
              .innerJoin(workspaceAttempts, eq(ociImageBuildJobs.runId, workspaceAttempts.id))
              .where(
                and(
                  ownerOrOrgNode,
                  ne(workspaceAttempts.status, "cancelled"),
                  eq(ociImageBuildJobs.status, "succeeded"),
                  or(
                    eq(ociImageBuildJobs.publishedDigest, input.digest),
                    eq(ociImageBuildJobs.publishedDigestReference, input.digest),
                  ),
                ),
              )
              .limit(1);
            return row !== undefined;
          }),
        ),

      getWorkspaceOwnerForRuntime: (input) =>
        withRepoError(
          "getWorkspaceOwnerForRuntime",
          Effect.gen(function* () {
            if (input.runId !== undefined) {
              const [row] = yield* db
                .select({ ownerUserId: workspaceAttempts.ownerUserId })
                .from(workspaceAttempts)
                .where(eq(workspaceAttempts.id, input.runId))
                .limit(1);
              if (row !== undefined) {
                return row.ownerUserId;
              }
            }
            if (input.resourceId !== undefined) {
              const [row] = yield* db
                .select({ ownerUserId: workspaceAttempts.ownerUserId })
                .from(workspaceRuntimeInstances)
                .innerJoin(
                  workspaceAttempts,
                  eq(workspaceRuntimeInstances.runId, workspaceAttempts.id),
                )
                .where(eq(workspaceRuntimeInstances.resourceId, input.resourceId))
                .limit(1);
              return row?.ownerUserId;
            }
            return undefined;
          }),
        ),

      getRunIdForRuntimeResource: (resourceId) =>
        withRepoError(
          "getRunIdForRuntimeResource",
          Effect.map(
            db
              .select({ runId: workspaceRuntimeInstances.runId })
              .from(workspaceRuntimeInstances)
              .where(eq(workspaceRuntimeInstances.resourceId, resourceId))
              .limit(1),
            ([row]) => row?.runId,
          ),
        ),
    } satisfies ComputeNodesRepoService;
  },
);

export const layer: Layer.Layer<ComputeNodesRepo, never, SealantDB> = Layer.effect(
  ComputeNodesRepo,
  make,
);
