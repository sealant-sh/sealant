import { Effect, Layer } from "effect";

import type { ComputeNode, ComputeNodePairing, ComputeNodeToken } from "../../schema.js";
import {
  ComputeNodeRepoInvariantError,
  ComputeNodesRepo,
  type ComputeNodeRepoError,
  type ComputeNodesRepoService,
  type ConsumeComputeNodePairingResult,
} from "./service.js";

/** Optional initial fixtures for {@link makeMemory} in unit tests. */
export interface ComputeNodesRepoMemoryOptions {
  readonly authorizedDigests?: ReadonlyArray<{
    readonly ownerUserId: string;
    readonly digest: string;
  }>;
  readonly workspaceOwners?: {
    readonly byRunId?: Readonly<Record<string, string>>;
    readonly byResourceId?: Readonly<Record<string, string>>;
  };
}

/** Faithful in-memory implementation of {@link ComputeNodesRepo} for unit tests. */
export const makeMemoryWith = (
  options: ComputeNodesRepoMemoryOptions = {},
): Effect.Effect<ComputeNodesRepo["Service"]> =>
  Effect.sync(() => {
    const nodes = new Map<string, ComputeNode>();
    const tokensById = new Map<string, ComputeNodeToken>();
    const tokensByHash = new Map<string, string>();
    const pairingsByHash = new Map<string, ComputeNodePairing>();
    const authorizedDigests = new Set<string>(
      (options.authorizedDigests ?? []).map((entry) => `${entry.ownerUserId}\0${entry.digest}`),
    );
    const ownerByRunId = new Map<string, string>(
      Object.entries(options.workspaceOwners?.byRunId ?? {}),
    );
    const ownerByResourceId = new Map<string, string>(
      Object.entries(options.workspaceOwners?.byResourceId ?? {}),
    );

    return {
      createPairing: (input) =>
        Effect.suspend(() => {
          if (pairingsByHash.has(input.codeHash)) {
            return Effect.fail(
              new ComputeNodeRepoInvariantError({
                operation: "createPairing",
                message: "Duplicate pairing code hash.",
              }),
            );
          }
          const pairing: ComputeNodePairing = {
            id: input.id,
            ownerUserId: input.ownerUserId,
            scope: input.scope ?? "personal",
            organizationId: input.organizationId ?? null,
            name: input.name,
            codeHash: input.codeHash,
            expiresAt: input.expiresAt,
            consumedAt: null,
            revokedAt: null,
            nodeId: null,
            createdAt: new Date(),
          };
          pairingsByHash.set(input.codeHash, pairing);
          return Effect.succeed(pairing);
        }),

      consumePairingAndCreateNode: (input) =>
        Effect.suspend<ConsumeComputeNodePairingResult, ComputeNodeRepoError, never>(() => {
          const existing = pairingsByHash.get(input.codeHash);
          if (existing === undefined) {
            return Effect.succeed({ outcome: "not-found" as const });
          }
          if (existing.revokedAt !== null) {
            return Effect.succeed({ outcome: "revoked" as const });
          }
          if (existing.consumedAt !== null) {
            return Effect.succeed({ outcome: "already-used" as const });
          }
          if (existing.expiresAt.getTime() <= input.now.getTime()) {
            return Effect.succeed({ outcome: "expired" as const });
          }
          if (tokensByHash.has(input.tokenHash)) {
            return Effect.fail(
              new ComputeNodeRepoInvariantError({
                operation: "consumePairingAndCreateNode",
                message: "Duplicate compute node token hash.",
              }),
            );
          }
          const nodeName =
            input.nameOverride !== undefined && input.nameOverride.trim().length > 0
              ? input.nameOverride.trim()
              : existing.name;
          const node: ComputeNode = {
            id: input.nodeId,
            ownerUserId: existing.ownerUserId,
            scope: existing.scope,
            organizationId: existing.organizationId,
            name: nodeName,
            status: "offline",
            activeConnectionId: null,
            capabilitiesJson: null,
            lastSeenAt: null,
            revokedAt: null,
            createdAt: input.now,
            updatedAt: input.now,
          };
          const token: ComputeNodeToken = {
            id: input.tokenId,
            nodeId: node.id,
            ownerUserId: existing.ownerUserId,
            tokenHash: input.tokenHash,
            expiresAt: input.tokenExpiresAt ?? null,
            revokedAt: null,
            lastUsedAt: null,
            createdAt: input.now,
          };
          const pairing: ComputeNodePairing = {
            ...existing,
            consumedAt: input.now,
            nodeId: node.id,
          };
          nodes.set(node.id, node);
          tokensById.set(token.id, token);
          tokensByHash.set(token.tokenHash, token.id);
          pairingsByHash.set(input.codeHash, pairing);
          return Effect.succeed({ outcome: "consumed" as const, pairing, node, token });
        }),

      getNodeById: (nodeId) => Effect.sync(() => nodes.get(nodeId)),

      getNodeForOwner: (input) =>
        Effect.sync(() => {
          const node = nodes.get(input.nodeId);
          if (node === undefined) return undefined;
          if (node.ownerUserId === input.ownerUserId) return node;
          if (
            node.scope === "organization" &&
            input.organizationId != null &&
            input.organizationId.length > 0 &&
            node.organizationId === input.organizationId
          ) {
            return node;
          }
          return undefined;
        }),

      listNodesForOwner: (ownerUserId, query) =>
        Effect.sync(() => {
          const orgId = query?.organizationId;
          return [...nodes.values()]
            .filter(
              (node) =>
                node.ownerUserId === ownerUserId ||
                (node.scope === "organization" &&
                  orgId != null &&
                  orgId.length > 0 &&
                  node.organizationId === orgId),
            )
            .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
        }),

      getActiveTokenByHash: (input) =>
        Effect.sync(() => {
          const tokenId = tokensByHash.get(input.tokenHash);
          if (tokenId === undefined) return undefined;
          const token = tokensById.get(tokenId);
          if (token === undefined || token.revokedAt !== null) return undefined;
          if (token.expiresAt !== null && token.expiresAt.getTime() <= input.now.getTime()) {
            return undefined;
          }
          const node = nodes.get(token.nodeId);
          if (node === undefined || node.revokedAt !== null) return undefined;
          return { token, node };
        }),

      touchTokenLastUsed: (input) =>
        Effect.sync(() => {
          const token = tokensById.get(input.tokenId);
          if (token !== undefined) {
            tokensById.set(input.tokenId, { ...token, lastUsedAt: input.at });
          }
        }),

      markNodeOnline: (input) =>
        Effect.sync(() => {
          const node = nodes.get(input.nodeId);
          if (node === undefined || node.revokedAt !== null) return null;
          const updated: ComputeNode = {
            ...node,
            status: "online",
            activeConnectionId:
              input.connectionId === undefined ? node.activeConnectionId : input.connectionId,
            lastSeenAt: input.seenAt,
            updatedAt: input.seenAt,
            capabilitiesJson:
              input.capabilities === undefined ? node.capabilitiesJson : input.capabilities,
          };
          nodes.set(input.nodeId, updated);
          return updated;
        }),

      markNodeOffline: (input) =>
        Effect.sync(() => {
          const node = nodes.get(input.nodeId);
          if (node === undefined || node.revokedAt !== null) return null;
          if (
            input.expectedConnectionId !== undefined &&
            node.activeConnectionId !== input.expectedConnectionId
          ) {
            return null;
          }
          const updated: ComputeNode = {
            ...node,
            status: "offline",
            activeConnectionId: null,
            updatedAt: input.at,
          };
          nodes.set(input.nodeId, updated);
          return updated;
        }),

      updateNodeCapabilities: (input) =>
        Effect.sync(() => {
          const node = nodes.get(input.nodeId);
          if (node === undefined || node.revokedAt !== null) return null;
          const updated: ComputeNode = {
            ...node,
            capabilitiesJson: input.capabilities,
            lastSeenAt: input.seenAt,
            updatedAt: input.seenAt,
          };
          nodes.set(input.nodeId, updated);
          return updated;
        }),

      revokeNodeForOwner: (input) =>
        Effect.sync(() => {
          const node = nodes.get(input.nodeId);
          const allowed =
            node !== undefined &&
            (node.ownerUserId === input.ownerUserId ||
              (node.scope === "organization" &&
                input.organizationId != null &&
                input.organizationId.length > 0 &&
                node.organizationId === input.organizationId));
          if (!allowed) return null;
          const updated: ComputeNode = {
            ...node,
            status: "revoked",
            activeConnectionId: null,
            revokedAt: node.revokedAt ?? input.at,
            updatedAt: input.at,
          };
          nodes.set(input.nodeId, updated);
          for (const [id, token] of tokensById.entries()) {
            if (token.nodeId === node.id && token.revokedAt === null) {
              tokensById.set(id, { ...token, revokedAt: input.at });
            }
          }
          return updated;
        }),

      revokeAllNodesForOwner: (input) =>
        Effect.sync(() => {
          const revokedIds: string[] = [];
          for (const [id, node] of nodes.entries()) {
            if (node.ownerUserId === input.ownerUserId && node.revokedAt === null) {
              nodes.set(id, {
                ...node,
                status: "revoked",
                activeConnectionId: null,
                revokedAt: input.at,
                updatedAt: input.at,
              });
              revokedIds.push(id);
            }
          }
          for (const [id, token] of tokensById.entries()) {
            if (token.ownerUserId === input.ownerUserId && token.revokedAt === null) {
              tokensById.set(id, { ...token, revokedAt: input.at });
            }
          }
          for (const [codeHash, pairing] of pairingsByHash.entries()) {
            if (
              pairing.ownerUserId === input.ownerUserId &&
              pairing.consumedAt === null &&
              pairing.revokedAt === null
            ) {
              pairingsByHash.set(codeHash, { ...pairing, revokedAt: input.at });
            }
          }
          return revokedIds;
        }),

      isDigestAuthorizedForOwner: (input) =>
        Effect.sync(() => authorizedDigests.has(`${input.ownerUserId}\0${input.digest}`)),

      getWorkspaceOwnerForRuntime: (input) =>
        Effect.sync(() => {
          if (input.runId !== undefined) {
            const byRun = ownerByRunId.get(input.runId);
            if (byRun !== undefined) return byRun;
          }
          if (input.resourceId !== undefined) {
            return ownerByResourceId.get(input.resourceId);
          }
          return undefined;
        }),

      getRunIdForRuntimeResource: () => Effect.succeed(undefined),
    } satisfies ComputeNodesRepoService;
  });

export const makeMemory: Effect.Effect<ComputeNodesRepo["Service"]> = makeMemoryWith();

export const layerMemoryWith = (
  options: ComputeNodesRepoMemoryOptions,
): Layer.Layer<ComputeNodesRepo> => Layer.effect(ComputeNodesRepo, makeMemoryWith(options));

export const layerMemory: Layer.Layer<ComputeNodesRepo> = Layer.effect(
  ComputeNodesRepo,
  makeMemory,
);
