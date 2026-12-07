import { Context, type Effect, type Redacted, Schema } from "effect";

import type { PairedNodeLocalGatewayConfig } from "../local-gateway.js";
import type {
  GatewayRelayEndpoint,
  RESOURCE_TUNNEL_CIDR,
  RESOURCE_TUNNEL_CLIENT_IP,
  RESOURCE_TUNNEL_DNS_IP,
  RESOURCE_TUNNEL_GATEWAY_IP,
  RESOURCE_TUNNEL_MTU,
} from "../network-policy.js";

/** Safe paired-node resource tunnel error; never exposes WireGuard private keys or ciphertext. */
export class PairedNodeResourceTunnelError extends Schema.TaggedError<PairedNodeResourceTunnelError>()(
  "PairedNodeResourceTunnelError",
  {
    code: Schema.Literals([
      "not-found",
      "unauthorized",
      "offline",
      "invalid-policy",
      "key-custody-failed",
      "configure-failed",
    ]),
    message: Schema.String,
  },
) {}

/** Safe public status snapshot for one paired-node resource tunnel (never contains private keys). */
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
  readonly tunnelCidr: typeof RESOURCE_TUNNEL_CIDR;
  readonly gatewayIp: typeof RESOURCE_TUNNEL_GATEWAY_IP;
  readonly clientIp: typeof RESOURCE_TUNNEL_CLIENT_IP;
  readonly dnsIp: typeof RESOURCE_TUNNEL_DNS_IP;
  readonly mtu: typeof RESOURCE_TUNNEL_MTU;
  readonly attached: boolean;
  readonly createdAt: Date;
  readonly rotatedAt: Date | null;
}

/** Prepared server + peer material for one paired-node resource tunnel. Private keys are `Redacted`. */
export interface PreparedPairedNodeResourceTunnel {
  readonly status: PairedNodeResourceTunnelStatus;
  readonly gatewayPrivateKey: Redacted.Redacted;
  readonly peerConfig: PairedNodeLocalGatewayConfig;
}

export interface PreparePairedNodeResourceTunnelInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly reachSubnet: string;
  readonly aliases: ReadonlyArray<string>;
  readonly gateway: GatewayRelayEndpoint;
  /**
   * When true (default), delivers `resource-tunnel.configure` RPC to the connected paired node.
   * Set false only when the caller bundles the peer config directly into a launch RPC.
   */
  readonly pushToNode?: boolean;
}

export interface RotatePairedNodeResourceTunnelInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly pushToNode?: boolean;
}

export interface PairedNodeResourceTunnelLookupInput {
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
}

export interface ClosePairedNodeResourceTunnelInput extends PairedNodeResourceTunnelLookupInput {
  readonly notifyNode?: boolean;
}

export interface PairedNodeResourceTunnelManagerService {
  readonly prepare: (
    input: PreparePairedNodeResourceTunnelInput,
  ) => Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError>;
  readonly rotateKeys: (
    input: RotatePairedNodeResourceTunnelInput,
  ) => Effect.Effect<PreparedPairedNodeResourceTunnel, PairedNodeResourceTunnelError>;
  readonly get: (
    input: PairedNodeResourceTunnelLookupInput,
  ) => Effect.Effect<PairedNodeResourceTunnelStatus, PairedNodeResourceTunnelError>;
  readonly listForNode: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<ReadonlyArray<PairedNodeResourceTunnelStatus>, PairedNodeResourceTunnelError>;
  readonly close: (
    input: ClosePairedNodeResourceTunnelInput,
  ) => Effect.Effect<boolean, PairedNodeResourceTunnelError>;
  /** Immediately tears down all active tunnels, carriers, and sealed keys for a revoked node. */
  readonly revokeNode: (nodeId: string) => Effect.Effect<number>;
}

/**
 * Manages WireGuard-over-WSS resource tunnels for paired compute nodes (`mend node`, SLNT-1585):
 * owner-scoped admission, fail-closed RFC1918 reach-subnet validation, sealed X25519 key custody
 * & rotation, shared `ResourceTunnelCarrier` wiring, and immediate teardown on `4001` revocation.
 */
export class PairedNodeResourceTunnelManager extends Context.Service<
  PairedNodeResourceTunnelManager,
  PairedNodeResourceTunnelManagerService
>()("@sealant/workspaces/runtime/resource-tunnel/paired-node/PairedNodeResourceTunnelManager") {}
