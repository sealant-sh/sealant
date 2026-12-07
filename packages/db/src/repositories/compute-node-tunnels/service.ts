import { Context, type Effect, Schema } from "effect";

import type { ComputeNodeTunnel } from "../../schema.js";

/** Dedicated UDP listen-port range for paired-node server gateways (disjoint from Boat 61000..61511). */
export const PAIRED_NODE_GATEWAY_PORTS = {
  first: 61_512,
  last: 61_999,
} as const;

/** Default lease duration protecting an in-flight `preparing` row from sweep reclamation. */
export const PAIRED_NODE_PREPARE_LEASE_MS = 120_000;

export const computeNodeTunnelRepoOperationSchema = Schema.Literals([
  "createPreparing",
  "updatePreparingEndpoint",
  "commitPrepared",
  "updateActiveConfig",
  "markPeerAliasesAcked",
  "claimAbandonedPreparing",
  "abortPrepare",
  "getByRunId",
  "listActiveForNode",
  "listActiveForWorkspace",
  "listAllActive",
  "listAllPreparing",
  "listTeardownPendingForNode",
  "listAllTeardownPending",
  "stagePendingRotation",
  "commitPendingRotation",
  "markTeardownPending",
  "markGatewayRemoved",
  "markPeerTornDown",
  "markNodeRevoked",
]);
export type ComputeNodeTunnelRepoOperation = typeof computeNodeTunnelRepoOperationSchema.Type;

export class ComputeNodeTunnelRepoInvariantError extends Schema.TaggedError<ComputeNodeTunnelRepoInvariantError>()(
  "ComputeNodeTunnelRepoInvariantError",
  {
    operation: computeNodeTunnelRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class ComputeNodeTunnelRepoUnexpectedError extends Schema.TaggedError<ComputeNodeTunnelRepoUnexpectedError>()(
  "ComputeNodeTunnelRepoUnexpectedError",
  {
    operation: computeNodeTunnelRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const computeNodeTunnelRepoErrorSchema = Schema.Union([
  ComputeNodeTunnelRepoInvariantError,
  ComputeNodeTunnelRepoUnexpectedError,
]);
export type ComputeNodeTunnelRepoError = typeof computeNodeTunnelRepoErrorSchema.Type;

export interface CreatePreparingComputeNodeTunnelInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly workspaceId: string;
  readonly reservationId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
  readonly aliases: readonly string[];
  /** Gateway host identifier scoping unique UDP port allocation (defaults to `"default"`). */
  readonly gatewayHostId?: string;
  readonly gatewayHost: string;
  /** Explicit UDP port (e.g. test gateway); if omitted, allocated collision-free in `61512..61999`. */
  readonly gatewayPort?: number;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly sealedKeys: string;
  /** Optional explicit lease expiry; defaults to `now + PAIRED_NODE_PREPARE_LEASE_MS`. */
  readonly prepareLeaseUntil?: Date;
  readonly now: Date;
}

export interface StagePendingRotationInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly expectedKeyGeneration: number;
  readonly pendingKeyGeneration: number;
  readonly pendingGatewayPublicKey: string;
  readonly pendingClientPublicKey: string;
  readonly pendingSealedKeys: string;
  readonly now: Date;
}

export interface ComputeNodeTunnelsRepoService {
  readonly createPreparing: (
    input: CreatePreparingComputeNodeTunnelInput,
  ) => Effect.Effect<ComputeNodeTunnel, ComputeNodeTunnelRepoError>;
  readonly updatePreparingEndpoint: (input: {
    readonly runId: string;
    readonly reachSubnet: string;
    readonly aliases: readonly string[];
    readonly gatewayHost: string;
    readonly gatewayPort: number;
    readonly sealedKeys: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly commitPrepared: (input: {
    readonly runId: string;
    readonly reachSubnet: string;
    readonly aliases: readonly string[];
    readonly peerAckedAliases?: readonly string[] | null;
    readonly gatewayHost: string;
    readonly gatewayPort: number;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly updateActiveConfig: (input: {
    readonly runId: string;
    readonly aliases: readonly string[];
    readonly gatewayHost: string;
    readonly gatewayPort: number;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  /** Records that the paired PC explicitly acknowledged the given alias set. */
  readonly markPeerAliasesAcked: (input: {
    readonly runId: string;
    readonly aliases: readonly string[];
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  /**
   * Atomically claims an abandoned `preparing` row whose lease has expired, transitioning it to
   * `teardown_pending` ONLY when it still matches `state = 'preparing'` and `reservationId`.
   * Never touches a row that committed concurrently or holds an active lease.
   */
  readonly claimAbandonedPreparing: (input: {
    readonly runId: string;
    readonly expectedReservationId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly abortPrepare: (runId: string) => Effect.Effect<boolean, ComputeNodeTunnelRepoError>;
  readonly getByRunId: (
    runId: string,
  ) => Effect.Effect<ComputeNodeTunnel | undefined, ComputeNodeTunnelRepoError>;
  readonly listActiveForNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<readonly ComputeNodeTunnel[], ComputeNodeTunnelRepoError>;
  readonly listActiveForWorkspace: (
    workspaceId: string,
  ) => Effect.Effect<readonly ComputeNodeTunnel[], ComputeNodeTunnelRepoError>;
  readonly listAllActive: () => Effect.Effect<
    readonly ComputeNodeTunnel[],
    ComputeNodeTunnelRepoError
  >;
  readonly listAllPreparing: () => Effect.Effect<
    readonly ComputeNodeTunnel[],
    ComputeNodeTunnelRepoError
  >;
  readonly listTeardownPendingForNode: (
    nodeId: string,
  ) => Effect.Effect<readonly ComputeNodeTunnel[], ComputeNodeTunnelRepoError>;
  readonly listAllTeardownPending: () => Effect.Effect<
    readonly ComputeNodeTunnel[],
    ComputeNodeTunnelRepoError
  >;
  /**
   * Atomically stages pending rotation keys if none are staged yet; if a pending rotation is
   * already staged for the active row, returns the existing row unchanged so retries are
   * idempotent and reuse the exact same pending keypair.
   */
  readonly stagePendingRotation: (
    input: StagePendingRotationInput,
  ) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly commitPendingRotation: (input: {
    readonly runId: string;
    readonly expectedPendingKeyGeneration: number;
    readonly peerAckedAliases?: readonly string[];
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly markTeardownPending: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  /**
   * Records verified removal of the server-side Docker gateway for `runId`. Transitions the row
   * to `closed` automatically if `peerTornDownAt` is already set.
   */
  readonly markGatewayRemoved: (input: {
    readonly runId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  /**
   * Records verified PC-side teardown (`tornDown: true`) or confirmed permanent revocation for
   * `runId`. Transitions the row to `closed` automatically if `gatewayRemovedAt` is already set.
   */
  readonly markPeerTornDown: (input: {
    readonly runId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  /**
   * Marks all non-closed tunnels for a revoked node as `teardown_pending` with `peerTornDownAt`
   * stamped (auto-closing any row whose Docker gateway is already removed), returning every
   * affected row so the worker can remove any remaining Docker gateways and never strand them.
   */
  readonly markNodeRevoked: (input: {
    readonly nodeId: string;
    readonly now: Date;
  }) => Effect.Effect<readonly ComputeNodeTunnel[], ComputeNodeTunnelRepoError>;
}

export class ComputeNodeTunnelsRepo extends Context.Service<
  ComputeNodeTunnelsRepo,
  ComputeNodeTunnelsRepoService
>()("@sealant/db/repositories/compute-node-tunnels/ComputeNodeTunnelsRepo") {}
