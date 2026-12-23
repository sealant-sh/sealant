import { Context, Effect, Schema } from "effect";

import type {
  ComputeNode,
  ComputeNodeCapabilitiesRecord,
  ComputeNodePairing,
  ComputeNodeScope,
  ComputeNodeToken,
} from "../../schema.js";

export interface CreateComputeNodePairingInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly scope?: ComputeNodeScope;
  readonly organizationId?: string | null;
  readonly name: string;
  readonly codeHash: string;
  readonly expiresAt: Date;
}

export interface ConsumeComputeNodePairingInput {
  readonly codeHash: string;
  readonly nodeId: string;
  readonly tokenId: string;
  readonly tokenHash: string;
  readonly nameOverride?: string;
  readonly now: Date;
  readonly tokenExpiresAt?: Date | null;
}

export type ConsumeComputeNodePairingResult =
  | {
      readonly outcome: "consumed";
      readonly pairing: ComputeNodePairing;
      readonly node: ComputeNode;
      readonly token: ComputeNodeToken;
    }
  | { readonly outcome: "not-found" }
  | { readonly outcome: "already-used" }
  | { readonly outcome: "revoked" }
  | { readonly outcome: "expired" };

export interface ActiveComputeNodeToken {
  readonly token: ComputeNodeToken;
  readonly node: ComputeNode;
}

export const computeNodeRepoOperationSchema = Schema.Literals([
  "createPairing",
  "consumePairingAndCreateNode",
  "getNodeById",
  "getNodeForOwner",
  "listNodesForOwner",
  "getActiveTokenByHash",
  "touchTokenLastUsed",
  "markNodeOnline",
  "markNodeOffline",
  "updateNodeCapabilities",
  "revokeNodeForOwner",
  "revokeAllNodesForOwner",
  "isDigestAuthorizedForOwner",
  "getWorkspaceOwnerForRuntime",
  "getRunIdForRuntimeResource",
]);

export class ComputeNodeRepoInvariantError extends Schema.TaggedError<ComputeNodeRepoInvariantError>()(
  "ComputeNodeRepoInvariantError",
  {
    operation: computeNodeRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class ComputeNodeRepoUnexpectedError extends Schema.TaggedError<ComputeNodeRepoUnexpectedError>()(
  "ComputeNodeRepoUnexpectedError",
  {
    operation: computeNodeRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const computeNodeRepoErrorSchema = Schema.Union([
  ComputeNodeRepoInvariantError,
  ComputeNodeRepoUnexpectedError,
]);

export type ComputeNodeRepoError = typeof computeNodeRepoErrorSchema.Type;

export interface ComputeNodesRepoService {
  readonly createPairing: (
    input: CreateComputeNodePairingInput,
  ) => Effect.Effect<ComputeNodePairing, ComputeNodeRepoError>;
  /**
   * Atomically consumes an unused, unexpired pairing code and creates its `compute_nodes` row
   * and initial `compute_node_tokens` row in one transaction. Concurrent exchanges on the same
   * code return `"already-used"` for every caller after the first.
   */
  readonly consumePairingAndCreateNode: (
    input: ConsumeComputeNodePairingInput,
  ) => Effect.Effect<ConsumeComputeNodePairingResult, ComputeNodeRepoError>;
  readonly getNodeById: (
    nodeId: string,
  ) => Effect.Effect<ComputeNode | undefined, ComputeNodeRepoError>;
  readonly getNodeForOwner: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
  }) => Effect.Effect<ComputeNode | undefined, ComputeNodeRepoError>;
  readonly listNodesForOwner: (
    ownerUserId: string,
    options?: { readonly organizationId?: string | null },
  ) => Effect.Effect<readonly ComputeNode[], ComputeNodeRepoError>;
  /**
   * Resolves a bearer token hash only when the token is unrevoked and unexpired AND its node is
   * unrevoked. Returns `undefined` for unknown, revoked or expired credentials (fail closed).
   */
  readonly getActiveTokenByHash: (input: {
    readonly tokenHash: string;
    readonly now: Date;
  }) => Effect.Effect<ActiveComputeNodeToken | undefined, ComputeNodeRepoError>;
  readonly touchTokenLastUsed: (input: {
    readonly tokenId: string;
    readonly at: Date;
  }) => Effect.Effect<void, ComputeNodeRepoError>;
  /**
   * Marks a non-revoked node online and records its active connection generation id; returns `null`
   * if the node does not exist or is revoked.
   */
  readonly markNodeOnline: (input: {
    readonly nodeId: string;
    readonly seenAt: Date;
    readonly connectionId?: string | null;
    readonly capabilities?: ComputeNodeCapabilitiesRecord | null;
  }) => Effect.Effect<ComputeNode | null, ComputeNodeRepoError>;
  /**
   * Marks a non-revoked node offline; returns `null` if the node does not exist, is revoked, or
   * (when `expectedConnectionId` is supplied) has already been replaced by a newer connection.
   */
  readonly markNodeOffline: (input: {
    readonly nodeId: string;
    readonly at: Date;
    readonly expectedConnectionId?: string;
  }) => Effect.Effect<ComputeNode | null, ComputeNodeRepoError>;
  readonly updateNodeCapabilities: (input: {
    readonly nodeId: string;
    readonly capabilities: ComputeNodeCapabilitiesRecord;
    readonly seenAt: Date;
  }) => Effect.Effect<ComputeNode | null, ComputeNodeRepoError>;
  /**
   * Revokes the owner's node and all of its active tokens in one transaction. Returns `null` if
   * the owner has no such node. Idempotent for an already-revoked node.
   */
  readonly revokeNodeForOwner: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
    readonly at: Date;
  }) => Effect.Effect<ComputeNode | null, ComputeNodeRepoError>;
  /**
   * Revokes every non-revoked node, active token, and unconsumed pairing owned by `ownerUserId` in
   * one transaction; returns the revoked node ids.
   */
  readonly revokeAllNodesForOwner: (input: {
    readonly ownerUserId: string;
    readonly at: Date;
  }) => Effect.Effect<readonly string[], ComputeNodeRepoError>;
  /**
   * Returns `true` ONLY if `digest` (`sha256:<64 hex>`) was published by a succeeded workspace
   * image build belonging to `ownerUserId` whose workspace attempt is not cancelled. Used to
   * authorize single-box OCI image pulls so a node can never exfiltrate foreign or arbitrary host
   * Docker images.
   */
  readonly isDigestAuthorizedForOwner: (input: {
    readonly ownerUserId: string;
    readonly digest: string;
    readonly nodeId?: string;
    readonly scope?: ComputeNodeScope;
    readonly organizationId?: string | null;
  }) => Effect.Effect<boolean, ComputeNodeRepoError>;
  /**
   * Resolves the authoritative persisted `workspace_attempts.owner_user_id` for a workspace run
   * or runtime `resourceId`, so worker lifecycle sweeps never infer ownership from a target node.
   */
  readonly getWorkspaceOwnerForRuntime: (input: {
    readonly runId?: string;
    readonly resourceId?: string;
  }) => Effect.Effect<string | undefined, ComputeNodeRepoError>;
  /**
   * Resolves the authoritative `workspace_runtime_instances.run_id` for a paired-node `resourceId`,
   * so worker stops can tear down the run's resource tunnel even across process restarts.
   */
  readonly getRunIdForRuntimeResource: (
    resourceId: string,
  ) => Effect.Effect<string | undefined, ComputeNodeRepoError>;
}

export class ComputeNodesRepo extends Context.Service<ComputeNodesRepo, ComputeNodesRepoService>()(
  "@sealant/db/repositories/compute-nodes/ComputeNodesRepo",
) {}
