import type { ComputeNode, ComputeNodeScope } from "@sealant/db";
import { Context, Effect, Redacted, Schema } from "effect";

export const DEFAULT_NODE_PAIRING_TTL_SECONDS = 300;
export const MAX_NODE_PAIRING_TTL_SECONDS = 900;
export const NODE_PAIRING_CODE_PREFIX = "slnt_pair_";
export const NODE_BEARER_TOKEN_PREFIX = "slnt_node_";

export class NodePairingInvalidError extends Schema.TaggedError<NodePairingInvalidError>()(
  "NodePairingInvalidError",
  {
    reason: Schema.Literals([
      "invalid-name",
      "invalid-scope",
      "invalid-code",
      "expired",
      "already-used",
      "revoked",
    ]),
    message: Schema.String,
  },
) {}

export class NodeAuthRefusedError extends Schema.TaggedError<NodeAuthRefusedError>()(
  "NodeAuthRefusedError",
  {
    reason: Schema.Literals(["missing", "invalid"]),
    message: Schema.String,
  },
) {}

export class NodeNotFoundError extends Schema.TaggedError<NodeNotFoundError>()(
  "NodeNotFoundError",
  {
    nodeId: Schema.String,
    message: Schema.String,
  },
) {}

export class NodePairingStoreError extends Schema.TaggedError<NodePairingStoreError>()(
  "NodePairingStoreError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export type NodePairingError =
  | NodePairingInvalidError
  | NodeAuthRefusedError
  | NodeNotFoundError
  | NodePairingStoreError;

export interface CreateNodePairingInput {
  readonly ownerUserId: string;
  readonly scope?: ComputeNodeScope;
  readonly organizationId?: string | null;
  readonly name: string;
  readonly ttlSeconds?: number;
}

export interface CreatedNodePairing {
  readonly pairingId: string;
  readonly ownerUserId: string;
  readonly scope: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly name: string;
  /** Single-use plaintext pairing code, shown once to the owner and never persisted. */
  readonly code: Redacted.Redacted;
  readonly expiresAt: Date;
}

export interface ExchangeNodePairingInput {
  readonly code: Redacted.Redacted;
  readonly name?: string;
}

export interface ExchangedNodePairing {
  readonly node: ComputeNode;
  readonly tokenId: string;
  /** Plaintext bearer credential returned once on exchange and never persisted. */
  readonly token: Redacted.Redacted;
}

export interface AuthenticatedComputeNode {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly scope: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly tokenId: string;
  readonly name: string;
}

export interface NodePairingServiceShape {
  readonly createPairing: (
    input: CreateNodePairingInput,
  ) => Effect.Effect<CreatedNodePairing, NodePairingInvalidError | NodePairingStoreError>;
  readonly exchangePairing: (
    input: ExchangeNodePairingInput,
  ) => Effect.Effect<ExchangedNodePairing, NodePairingInvalidError | NodePairingStoreError>;
  readonly authenticateNodeToken: (
    token: Redacted.Redacted,
  ) => Effect.Effect<AuthenticatedComputeNode, NodeAuthRefusedError | NodePairingStoreError>;
  /**
   * Verifies `nodeId` exists, is not revoked, and belongs to `ownerUserId`. Fails closed with
   * {@link NodeNotFoundError} for missing, revoked or foreign-owner nodes.
   */
  readonly assertNodeOwner: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
  }) => Effect.Effect<ComputeNode, NodeNotFoundError | NodePairingStoreError>;
  readonly getNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
  }) => Effect.Effect<ComputeNode, NodeNotFoundError | NodePairingStoreError>;
  readonly listNodes: (
    ownerUserId: string,
    options?: { readonly organizationId?: string | null },
  ) => Effect.Effect<readonly ComputeNode[], NodePairingStoreError>;
  readonly revokeNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
  }) => Effect.Effect<ComputeNode, NodeNotFoundError | NodePairingStoreError>;
  readonly revokeAllOwnerNodes: (
    ownerUserId: string,
  ) => Effect.Effect<readonly string[], NodePairingStoreError>;
}

export class NodePairingService extends Context.Service<
  NodePairingService,
  NodePairingServiceShape
>()("@sealant/workspaces/nodes/pairing/NodePairingService") {}
