/**
 * `Nodes`: owner-scoped paired personal compute nodes (`mend node`, ADR 0030) as Effects, acting
 * for `ActingOwner` (else the configured owner).
 */
import type {
  CloseNodeTunnelResponse,
  ComputeNodeScopeWire,
  ComputeNodeWire,
  CreateNodePairingResponse,
  DiscardNodePreservationResponse,
  ExportNodePreservationRequest,
  ExportNodePreservationResponse,
  GrantNodeLocalTicketRequest,
  GrantNodeLocalTicketResponse,
  NodeResourceTunnelStatusWire,
  RenewNodeLocalTicketRequest,
  RenewNodeLocalTicketResponse,
  RevokeNodeLocalTicketsRequest,
  RevokeNodeLocalTicketsResponse,
  RevokeNodeResponse,
  SendNodeFenceNoticeRequest,
  SendNodeFenceNoticeResponse,
} from "@sealant/api-contracts";
import { Context, type Effect } from "effect";

import type { EndpointError } from "../endpoint.js";

export interface PairNodeOptions {
  /** Human-readable name for the paired machine (e.g. `"workstation"`). */
  readonly name: string;
  /** Whether the machine serves only its owner (`personal`) or an entire organization (`organization`). */
  readonly scope?: ComputeNodeScopeWire | undefined;
  /** Organization scope for the node record (required when `scope === "organization"`). */
  readonly organizationId?: string | null | undefined;
  /** Optional lifetime for the single-use pairing code in seconds. */
  readonly ttlSeconds?: number | undefined;
}

export interface NodeScopeOptions {
  /** Optional organization id to include/authorize organization-scoped team compute nodes. */
  readonly organizationId?: string | undefined;
}

export interface NodesShape {
  /** Mint a short-lived single-use pairing code (`slnt_pair_...`) for the acting owner. */
  readonly pair: (
    options: PairNodeOptions,
  ) => Effect.Effect<CreateNodePairingResponse, EndpointError<"nodes", "createNodePairing">>;
  /** List the acting owner's paired compute nodes (and optionally an org's team nodes) merged with live connection status. */
  readonly list: (
    options?: NodeScopeOptions,
  ) => Effect.Effect<ReadonlyArray<ComputeNodeWire>, EndpointError<"nodes", "listNodes">>;
  /** Inspect one paired compute node accessible to the acting owner (or organization). */
  readonly get: (
    nodeId: string,
    options?: NodeScopeOptions,
  ) => Effect.Effect<ComputeNodeWire, EndpointError<"nodes", "getNode">>;
  /** Revoke a paired compute node's credentials and sever any live connection (close code 4001). */
  readonly revoke: (
    nodeId: string,
    options?: NodeScopeOptions,
  ) => Effect.Effect<RevokeNodeResponse, EndpointError<"nodes", "revokeNode">>;
  /** List active WireGuard-over-WSS resource tunnels bound to an owned paired compute node. */
  readonly listTunnels: (
    nodeId: string,
  ) => Effect.Effect<
    ReadonlyArray<NodeResourceTunnelStatusWire>,
    EndpointError<"nodes", "listNodeTunnels">
  >;
  /** Inspect one active paired-node resource tunnel (safe metadata only, never private keys). */
  readonly getTunnel: (
    nodeId: string,
    runId: string,
  ) => Effect.Effect<NodeResourceTunnelStatusWire, EndpointError<"nodes", "getNodeTunnel">>;
  /** Rotate X25519 keys for an active paired-node resource tunnel and push the new generation. */
  readonly rotateTunnelKeys: (
    nodeId: string,
    runId: string,
  ) => Effect.Effect<NodeResourceTunnelStatusWire, EndpointError<"nodes", "rotateNodeTunnelKeys">>;
  /** Tear down an active paired-node resource tunnel and release its carrier. */
  readonly closeTunnel: (
    nodeId: string,
    runId: string,
  ) => Effect.Effect<CloseNodeTunnelResponse, EndpointError<"nodes", "closeNodeTunnel">>;
  /** Push a single-use SHA-256 local attach ticket grant to an online paired compute node. */
  readonly grantLocalTicket: (
    nodeId: string,
    request: GrantNodeLocalTicketRequest,
    options?: NodeScopeOptions,
  ) => Effect.Effect<GrantNodeLocalTicketResponse, EndpointError<"nodes", "grantNodeLocalTicket">>;
  /** Extend the fail-closed validation lease for an active local attach ticket on a paired node. */
  readonly renewLocalTicket: (
    nodeId: string,
    request: RenewNodeLocalTicketRequest,
    options?: NodeScopeOptions,
  ) => Effect.Effect<RenewNodeLocalTicketResponse, EndpointError<"nodes", "renewNodeLocalTicket">>;
  /** Revoke pending grants and active local loopback connections on a paired compute node. */
  readonly revokeLocalTickets: (
    nodeId: string,
    request: RevokeNodeLocalTicketsRequest,
    options?: NodeScopeOptions,
  ) => Effect.Effect<
    RevokeNodeLocalTicketsResponse,
    EndpointError<"nodes", "revokeNodeLocalTickets">
  >;
  /** Notify a paired compute node that a workspace/run was fenced so it freezes and checks for unsaved edits. */
  readonly sendFenceNotice: (
    nodeId: string,
    request: SendNodeFenceNoticeRequest,
    options?: NodeScopeOptions,
  ) => Effect.Effect<SendNodeFenceNoticeResponse, EndpointError<"nodes", "sendNodeFenceNotice">>;
  /** Export a bounded git patch/bundle of preserved unsaved edits from a paired compute node. */
  readonly exportPreservation: (
    nodeId: string,
    preservationId: string,
    request?: ExportNodePreservationRequest,
    options?: NodeScopeOptions,
  ) => Effect.Effect<
    ExportNodePreservationResponse,
    EndpointError<"nodes", "exportNodePreservation">
  >;
  /** Discard a preserved fenced snapshot and its stopped container/VM on a paired compute node. */
  readonly discardPreservation: (
    nodeId: string,
    preservationId: string,
    options?: NodeScopeOptions,
  ) => Effect.Effect<
    DiscardNodePreservationResponse,
    EndpointError<"nodes", "discardNodePreservation">
  >;
}

export class Nodes extends Context.Service<Nodes, NodesShape>()(
  "@sealant/sdk/effect/nodes/Nodes",
) {}
