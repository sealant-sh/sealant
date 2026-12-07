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
  readonly ensureGateway: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly reservationId: string;
    readonly keyGeneration: number;
    readonly gatewayPrivateKey: Redacted.Redacted;
    readonly gatewayPublicKey: string;
    readonly clientPublicKey: string;
    readonly reachSubnet?: string;
    readonly aliases?: ReadonlyArray<string>;
    readonly gateway?: GatewayRelayEndpoint;
  }) => Effect.Effect<
    {
      readonly gateway: GatewayRelayEndpoint;
      readonly reachSubnet: string;
      readonly aliases: ReadonlyArray<string>;
    },
    PairedNodeResourceTunnelError
  >;
  readonly removeGateway: (input: {
    readonly runId: string;
    readonly nodeId: string;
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
  /** Optional explicit RFC1918 `/27` reach subnet; allocated by the gateway controller if omitted. */
  readonly reachSubnet?: string;
  /** Optional explicit resource DNS aliases; resolved from linked resources if omitted. */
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

export interface PairedNodeResourceTunnelManagerService {
  /**
   * Prepares (or idempotently re-applies) a per-run encrypted resource tunnel for a paired node:
   * reserves a hub streamId, seals X25519 keys, ensures the server gateway, attaches the carrier,
   * pushes `resource-tunnel.configure`, and commits durable Postgres custody.
   */
  readonly prepare: (
    input: PreparePairedNodeResourceTunnelInput,
  ) => Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError>;
  /**
   * Rotates WireGuard keys to the next generation atomically across BOTH the server gateway and
   * the paired PC, retaining pending keys in Postgres so a lost ack retries idempotently.
   */
  readonly rotateKeys: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly pushToNode?: boolean;
  }) => Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError>;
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
   * Closes a run's resource tunnel: marks `teardown_pending` in Postgres, releases the carrier,
   * removes the server gateway, and sends `resource-tunnel.teardown` to the paired PC (retaining
   * `teardown_pending` until acknowledged or reconciled on reconnect).
   */
  readonly close: (input: {
    readonly runId: string;
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly notifyNode?: boolean;
  }) => Effect.Effect<boolean, PairedNodeResourceTunnelError>;
  /** Immediately tears down all active/pending tunnels and server gateways for a revoked node. */
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
  /** Reconciles revoked nodes, pending teardowns, and active carriers from durable Postgres state. */
  readonly reconcile: () => Effect.Effect<void>;
}

export class PairedNodeResourceTunnelManager extends Context.Service<
  PairedNodeResourceTunnelManager,
  PairedNodeResourceTunnelManagerService
>()("@sealant/workspaces/runtime/resource-tunnel/paired-node/PairedNodeResourceTunnelManager") {}
