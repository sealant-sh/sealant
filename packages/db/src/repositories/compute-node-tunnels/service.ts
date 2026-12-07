import { Context, type Effect, Schema } from "effect";

import type { ComputeNodeTunnel } from "../../schema.js";

export const computeNodeTunnelRepoOperationSchema = Schema.Literals([
  "createPreparing",
  "commitPrepared",
  "updateActiveConfig",
  "abortPrepare",
  "getByRunId",
  "listActiveForNode",
  "listAllActive",
  "listTeardownPendingForNode",
  "listAllTeardownPending",
  "stagePendingRotation",
  "commitPendingRotation",
  "markTeardownPending",
  "markClosed",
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
  readonly reservationId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
  readonly aliases: readonly string[];
  readonly gatewayHost: string;
  readonly gatewayPort: number;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly sealedKeys: string;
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
  readonly commitPrepared: (input: {
    readonly runId: string;
    readonly reachSubnet: string;
    readonly aliases: readonly string[];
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
  readonly abortPrepare: (runId: string) => Effect.Effect<boolean, ComputeNodeTunnelRepoError>;
  readonly getByRunId: (
    runId: string,
  ) => Effect.Effect<ComputeNodeTunnel | undefined, ComputeNodeTunnelRepoError>;
  readonly listActiveForNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<readonly ComputeNodeTunnel[], ComputeNodeTunnelRepoError>;
  readonly listAllActive: () => Effect.Effect<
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
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly markTeardownPending: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly markClosed: (input: {
    readonly runId: string;
    readonly now: Date;
  }) => Effect.Effect<ComputeNodeTunnel | null, ComputeNodeTunnelRepoError>;
  readonly markNodeRevoked: (input: {
    readonly nodeId: string;
    readonly now: Date;
  }) => Effect.Effect<readonly string[], ComputeNodeTunnelRepoError>;
}

export class ComputeNodeTunnelsRepo extends Context.Service<
  ComputeNodeTunnelsRepo,
  ComputeNodeTunnelsRepoService
>()("@sealant/db/repositories/compute-node-tunnels/ComputeNodeTunnelsRepo") {}
