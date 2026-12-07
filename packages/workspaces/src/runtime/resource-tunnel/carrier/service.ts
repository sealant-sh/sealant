import { Context, type Effect, type Redacted } from "effect";

import type { NodeWssClientService } from "../../../nodes/hub/service.js";
import type { BoatTunnelConnection } from "../../boat/execution/shared.js";
import type { GatewayRelayEndpoint } from "../network-policy.js";

/** Boat outbound WebSocket carrier input (`/sealant/tunnel`). */
export interface BoatWsResourceTunnelCarrierInput<E = never> {
  readonly kind: "boat-ws";
  readonly runId: string;
  readonly connection: Effect.Effect<Redacted.Redacted<BoatTunnelConnection>, E>;
  readonly gateway: GatewayRelayEndpoint;
}

/** Paired-node multiplexed WSS datagram carrier input (`NodeFrameKindCode.ResourceDatagram`). */
export interface PairedNodeResourceTunnelCarrierInput {
  readonly kind: "paired-node";
  readonly runId: string;
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly streamId: number;
  readonly gateway: GatewayRelayEndpoint;
  readonly client: NodeWssClientService;
  /** Optional hook invoked immediately when the paired node is revoked (`4001`). */
  readonly onRevoked?: () => Effect.Effect<void>;
}

/** What one run's shared WireGuard-over-WSS resource tunnel carrier connects. */
export type ResourceTunnelCarrierInput<E = never> =
  | BoatWsResourceTunnelCarrierInput<E>
  | PairedNodeResourceTunnelCarrierInput;

export interface ResourceTunnelCarrierOptions {
  readonly reconnectMinMs: number;
  readonly reconnectMaxMs: number;
  readonly pingIntervalMs: number;
  readonly goneAttempts: number;
  readonly replacedHoldOffMs: number;
}

export interface ResourceTunnelCarrierService {
  /** Keep a carrier open for the run; a no-op while one matches the same endpoint & identity. */
  readonly ensure: <E>(input: ResourceTunnelCarrierInput<E>) => Effect.Effect<void>;
  /** Close the run's carrier, if any. */
  readonly release: (runId: string) => Effect.Effect<void>;
  /** Immediately close every paired-node carrier bound to `nodeId` (e.g. on `4001` revocation). */
  readonly releaseNode: (nodeId: string) => Effect.Effect<void>;
  /** Whether the run's carrier is currently attached and forwarding datagrams. */
  readonly attached: (runId: string) => Effect.Effect<boolean>;
  /** Completes once the run's carrier has made its first attempt to attach, attached or not. */
  readonly settled: (runId: string) => Effect.Effect<void>;
}

/**
 * Shared WireGuard-over-WebSocket resource tunnel carrier used by both Boat VMs and paired
 * personal compute nodes (`mend node`, ADR 0030 §4.B).
 */
export class ResourceTunnelCarrier extends Context.Service<
  ResourceTunnelCarrier,
  ResourceTunnelCarrierService
>()("@sealant/workspaces/runtime/resource-tunnel/carrier/ResourceTunnelCarrier") {}
