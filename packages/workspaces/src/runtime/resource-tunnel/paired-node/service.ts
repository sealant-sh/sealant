import { Context, type Effect, type Redacted, Schema } from "effect";

import type { PairedNodeLocalGatewayConfig } from "../local-gateway.js";
import type { GatewayRelayEndpoint } from "../network-policy.js";

export const pairedNodeResourceTunnelErrorCodeSchema = Schema.Literals([
  "unauthorized",
  "offline",
  "invalid-policy",
  "not-found",
  "key-custody-failed",
  "gateway-failed",
  "configure-failed",
  "storage-failed",
]);
export type PairedNodeResourceTunnelErrorCode = typeof pairedNodeResourceTunnelErrorCodeSchema.Type;

/** Safe typed error for paired-node resource tunnels (never echoes raw private keys or node text). */
export class PairedNodeResourceTunnelError extends Schema.TaggedError<PairedNodeResourceTunnelError>()(
  "PairedNodeResourceTunnelError",
  {
    code: pairedNodeResourceTunnelErrorCodeSchema,
    message: Schema.String,
  },
) {}

/**
 * Authoritative server-side WireGuard gateway controller owned by the process running the resource
 * host (worker in production, or test gateway in unit/E2E tests).
 */
export interface PairedNodeGatewayControllerService {
  /** Whether a real gateway host is configured on this worker (`false` for fail-closed unavailable stub). */
  readonly available?: boolean;
  /** Logical gateway host identifier used to scope collision-free UDP port allocation in Postgres. */
  readonly gatewayHostId?: string;
  /** Host IP/address the gateway publishes WireGuard UDP on (e.g. `127.0.0.1`). */
  readonly relayHost?: string;
  readonly ensureGateway: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly workspaceId: string;
    readonly reservationId: string;
    /** Persisted owner gateway host id; must match this controller's `gatewayHostId` when set. */
    readonly gatewayHostId?: string;
    readonly keyGeneration: number;
    readonly gatewayPrivateKey: Redacted.Redacted;
    readonly gatewayPublicKey: string;
    readonly clientPublicKey: string;
    readonly reachSubnet?: string;
    readonly aliases?: ReadonlyArray<string>;
    readonly gateway?: GatewayRelayEndpoint;
    /** True during key rotation so an existing owned gateway container is replaced with the new keys. */
    readonly replaceOnRekey?: boolean;
  }) => Effect.Effect<
    {
      readonly gateway: GatewayRelayEndpoint;
      readonly reachSubnet: string;
      readonly aliases: ReadonlyArray<string>;
    },
    PairedNodeResourceTunnelError
  >;
  /**
   * Removes the server-side gateway strictly using its persisted immutable identity
   * (`runId`, `nodeId`, `workspaceId`) — never dependent on a live resource link still existing.
   */
  readonly removeGateway: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly workspaceId: string;
    /** Persisted owner gateway host id; removal refuses to touch foreign-host rows. */
    readonly gatewayHostId?: string;
  }) => Effect.Effect<void, PairedNodeResourceTunnelError>;
}

export class PairedNodeGatewayController extends Context.Service<
  PairedNodeGatewayController,
  PairedNodeGatewayControllerService
>()("@sealant/workspaces/runtime/resource-tunnel/paired-node/PairedNodeGatewayController") {}

/** Public, non-secret status of one active paired-node resource tunnel. */
export interface PairedNodeResourceTunnelStatus {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly streamId: number;
  readonly keyGeneration: number;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
  readonly gatewayPublicKey: string;
  readonly clientPublicKey: string;
  readonly tunnelCidr: string;
  readonly gatewayIp: string;
  readonly clientIp: string;
  readonly dnsIp: string;
  readonly mtu: number;
  readonly attached: boolean;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
}

export interface PreparePairedNodeResourceTunnelInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  /** Immutable workspace id owning this run (persisted so gateway teardown never depends on live links). */
  readonly workspaceId?: string;
  /** Optional explicit RFC1918 `/27` reach subnet; allocated by the gateway controller if omitted. */
  readonly reachSubnet?: string;
  /** Optional explicit resource DNS aliases; derived from `desiredAttachments` if omitted. */
  readonly aliases?: ReadonlyArray<string>;
  /** Optional explicit gateway UDP relay endpoint; resolved by the gateway controller if omitted. */
  readonly gateway?: GatewayRelayEndpoint;
  /** Push `resource-tunnel.configure` RPC to the paired node (default `true`). */
  readonly pushToNode?: boolean;
}

export interface PreparedPairedNodeResourceTunnel {
  readonly status: PairedNodeResourceTunnelStatus;
  readonly gatewayPrivateKey: Redacted.Redacted;
  readonly peerConfig: PairedNodeLocalGatewayConfig;
}

export interface ClosePairedNodeResourceTunnelResult {
  /** `true` ONLY when BOTH server gateway removal and PC teardown have settled (`state === "closed"`). */
  readonly closed: boolean;
  /** `true` when durable `teardown_pending` is recorded and at least one side is still settling. */
  readonly pending: boolean;
}

export interface PairedNodeResourceTunnelManagerService {
  /** Whether this worker has a live gateway host configured (`false` on fail-closed unavailable gateway). */
  readonly gatewayAvailable?: boolean;
  /**
   * Prepares (or idempotently re-applies) a per-run encrypted resource tunnel for a paired node:
   * reserves a hub streamId, persists durable `preparing` custody BEFORE host mutation, ensures
   * the server gateway, attaches the carrier, pushes `resource-tunnel.configure`, and commits.
   */
  readonly prepare: (
    input: PreparePairedNodeResourceTunnelInput,
  ) => Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError>;
  /**
   * Rotates WireGuard keys to the next generation atomically across BOTH the server gateway and
   * the paired PC, retaining pending keys in Postgres so a lost ack retries idempotently.
   * Returns only non-secret tunnel status (no private key material crosses caller boundaries).
   */
  readonly rotateKeys: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly pushToNode?: boolean;
  }) => Effect.Effect<PairedNodeResourceTunnelStatus, PairedNodeResourceTunnelError>;
  /** Returns non-secret tunnel status for one active run, enforcing acting owner ownership. */
  readonly get: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<PairedNodeResourceTunnelStatus, PairedNodeResourceTunnelError>;
  /** Lists active resource tunnels for a paired node owned by `ownerUserId`. */
  readonly listForNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<ReadonlyArray<PairedNodeResourceTunnelStatus>, PairedNodeResourceTunnelError>;
  /**
   * Closes a run's resource tunnel: persists `teardown_pending` in Postgres, releases the carrier,
   * removes the server gateway (stamping `gatewayRemovedAt` only on verified removal), and sends
   * `resource-tunnel.teardown` (stamping `peerTornDownAt` only on verified `tornDown === true`).
   */
  readonly close: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly notifyNode?: boolean;
  }) => Effect.Effect<ClosePairedNodeResourceTunnelResult, PairedNodeResourceTunnelError>;
  /** Immediately tears down all active/pending tunnels and server gateways for a revoked node. */
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
  /**
   * Re-applies current resource links (`desiredAttachments`) to every active paired-node gateway
   * belonging to `workspaceId` so live link/unlink updates take effect immediately.
   */
  readonly refreshWorkspaceLinks: (workspaceId: string) => Effect.Effect<number>;
  /** Reconciles stranded `preparing` rows, revoked nodes, pending teardowns, and active carriers. */
  readonly reconcile: () => Effect.Effect<void>;
}

export class PairedNodeResourceTunnelManager extends Context.Service<
  PairedNodeResourceTunnelManager,
  PairedNodeResourceTunnelManagerService
>()("@sealant/workspaces/runtime/resource-tunnel/paired-node/PairedNodeResourceTunnelManager") {}
