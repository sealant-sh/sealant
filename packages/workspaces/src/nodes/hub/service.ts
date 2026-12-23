import type { ComputeNodeScope } from "@sealant/db";
import {
  type Cause,
  Context,
  type Deferred,
  Duration,
  Effect,
  Queue,
  Schema,
  type Scope,
} from "effect";

import type {
  NodeCapabilities,
  NodeControlOpen,
  NodeEvent,
  NodeForwardOpen,
  NodeRpcRequest,
} from "../protocol.js";

/** Close code sent to an older node socket replaced by a newer connection for the same nodeId. */
export const NODE_WS_CLOSE_REPLACED = 1012 as const;

/** Close code sent when a node's credentials are revoked or its owner is removed. */
export const NODE_WS_CLOSE_REVOKED = 4001 as const;

/** Close code sent when a node sends malformed binary frames. */
export const NODE_WS_CLOSE_PROTOCOL_ERROR = 1002 as const;

/** Minimal WebSocket contract implemented by `ws.WebSocket` and in-memory test sockets. */
export interface NodeSocket {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(data: Uint8Array, callback?: (error?: Error | null) => void): void;
  ping(): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  pause?(): void;
  resume?(): void;
  on(event: "message", listener: (data: unknown, isBinary: boolean) => void): void;
  on(event: "pong", listener: () => void): void;
  on(event: "close", listener: (code: number, reason: Buffer) => void): void;
  on(event: "error", listener: (error: Error) => void): void;
  off(event: "message", listener: (data: unknown, isBinary: boolean) => void): void;
  off(event: "pong", listener: () => void): void;
  off(event: "close", listener: (code: number, reason: Buffer) => void): void;
  off(event: "error", listener: (error: Error) => void): void;
}

export interface NodeHubLivenessSettings {
  readonly pingEvery: Duration.Input;
  readonly highWaterBytes: number;
  readonly stallLimit: Duration.Input;
}

export const DEFAULT_NODE_HUB_LIVENESS: NodeHubLivenessSettings = {
  pingEvery: Duration.seconds(30),
  highWaterBytes: 1024 * 1024,
  stallLimit: Duration.seconds(60),
};

export interface NodeHubIngressSettings {
  /** Max buffered inbound bytes allowed for a single multiplexed stream before closing it. */
  readonly maxStreamPendingBytes: number;
  /** Max buffered inbound bytes across all multiplexed streams on one node connection. */
  readonly maxConnectionPendingBytes: number;
  /** Max buffered inbound chunks per multiplexed stream. */
  readonly maxStreamQueueCapacity: number;
}

export const DEFAULT_NODE_RPC_TIMEOUT = Duration.seconds(30);

/** Bounded per-stream inbound queue depth; closes slow/abandoned readers before memory grows. */
export const NODE_STREAM_QUEUE_CAPACITY = 128;

/** Bounded per-stream inbound pending byte cap (4 MiB). */
export const NODE_STREAM_MAX_PENDING_BYTES = 4 * 1024 * 1024;

/** Bounded per-connection total inbound pending byte cap across all streams (8 MiB). */
export const NODE_CONNECTION_MAX_INGRESS_BYTES = 8 * 1024 * 1024;

/** Bounded dropping inbound datagram queue capacity per paired-node resource tunnel channel. */
export const NODE_RESOURCE_TUNNEL_QUEUE_CAPACITY = 256;

export const DEFAULT_NODE_HUB_INGRESS: NodeHubIngressSettings = {
  maxStreamPendingBytes: NODE_STREAM_MAX_PENDING_BYTES,
  maxConnectionPendingBytes: NODE_CONNECTION_MAX_INGRESS_BYTES,
  maxStreamQueueCapacity: NODE_STREAM_QUEUE_CAPACITY,
};

export class NodeOfflineError extends Schema.TaggedError<NodeOfflineError>()("NodeOfflineError", {
  nodeId: Schema.String,
  message: Schema.String,
}) {}

export class NodeOwnershipError extends Schema.TaggedError<NodeOwnershipError>()(
  "NodeOwnershipError",
  {
    nodeId: Schema.String,
    message: Schema.String,
  },
) {}

export class NodeRpcError extends Schema.TaggedError<NodeRpcError>()("NodeRpcError", {
  nodeId: Schema.String,
  code: Schema.String,
  message: Schema.String,
}) {}

export class NodeRpcTimeoutError extends Schema.TaggedError<NodeRpcTimeoutError>()(
  "NodeRpcTimeoutError",
  {
    nodeId: Schema.String,
    method: Schema.String,
    message: Schema.String,
  },
) {}

export class NodeStreamClosedError extends Schema.TaggedError<NodeStreamClosedError>()(
  "NodeStreamClosedError",
  {
    nodeId: Schema.String,
    streamId: Schema.Int,
    reason: Schema.String,
  },
) {}

export type NodeHubCallError =
  | NodeOfflineError
  | NodeOwnershipError
  | NodeRpcError
  | NodeRpcTimeoutError
  | NodeStreamClosedError;

export interface AttachNodeConnectionInput {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly scope?: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly socket: NodeSocket;
  readonly liveness?: NodeHubLivenessSettings;
  readonly ingress?: NodeHubIngressSettings;
}

export interface NodeConnectionSnapshot {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly scope: ComputeNodeScope;
  readonly organizationId: string | null;
  readonly connectedAt: Date;
  readonly lastHeartbeatAt: Date;
  readonly capabilities: NodeCapabilities | null;
}

export interface NodeMultiplexedStream {
  readonly nodeId: string;
  readonly streamId: number;
  readonly kind: "control" | "forward";
  readonly incoming: Queue.Dequeue<Uint8Array, Cause.Done>;
  readonly write: (chunk: Uint8Array) => Effect.Effect<void, NodeStreamClosedError>;
  readonly close: () => Effect.Effect<void>;
}

export type OpenNodeStreamInput =
  | {
      readonly nodeId: string;
      readonly ownerUserId: string;
      readonly organizationId?: string | null;
      readonly kind: "control";
      readonly open: NodeControlOpen;
    }
  | {
      readonly nodeId: string;
      readonly ownerUserId: string;
      readonly organizationId?: string | null;
      readonly kind: "forward";
      readonly open: NodeForwardOpen;
    };

export interface NodeHubEventEnvelope {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly event: NodeEvent;
}

export interface NodeResourceDatagramEnvelope {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly streamId: number;
  readonly datagram: Uint8Array;
}

export type NodeResourceTunnelCloseReason = "revoked" | "replaced" | "disconnected" | "released";

export interface OpenNodeResourceTunnelInput {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly organizationId?: string | null;
  /** Optional explicit streamId (1..0x7fffffff); allocated by the hub when omitted. */
  readonly streamId?: number;
}

/**
 * Scoped bidirectional WireGuard datagram channel multiplexed over a paired node's outbound WSS
 * connection (`NodeFrameKindCode.ResourceDatagram`). Strictly scoped to one `(nodeId, ownerUserId,
 * streamId)` tuple and torn down immediately on node revocation (`4001`), replacement (`1012`),
 * disconnect, or scope exit.
 */
export interface NodeResourceTunnelChannel {
  readonly nodeId: string;
  readonly ownerUserId: string;
  readonly streamId: number;
  readonly incoming: Queue.Dequeue<Uint8Array, Cause.Done>;
  readonly send: (
    datagram: Uint8Array,
  ) => Effect.Effect<void, NodeOfflineError | NodeOwnershipError | NodeStreamClosedError>;
  readonly closed: Deferred.Deferred<NodeResourceTunnelCloseReason>;
  readonly close: () => Effect.Effect<void>;
}

/**
 * Client-side control surface over live paired compute nodes: connection lookup, framed RPCs,
 * multiplexed bidirectional streams, and event subscriptions. Satisfied directly by {@link NodeWssHub}
 * inside the API process and by `NodeWssClientRemote` inside the worker process (A11).
 */
export interface NodeWssClientService {
  readonly isConnected: (nodeId: string) => Effect.Effect<boolean>;
  readonly connectionInfo: (nodeId: string) => Effect.Effect<NodeConnectionSnapshot | undefined>;
  /**
   * Sends one framed RPC request to `nodeId` and awaits its matching response. Fails closed with
   * {@link NodeOwnershipError} if `ownerUserId` does not match the connected node's owner.
   */
  readonly callRpc: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
    readonly request: NodeRpcRequest;
    readonly timeout?: Duration.Input;
  }) => Effect.Effect<unknown, NodeHubCallError>;
  /**
   * Opens a scoped bidirectional multiplexed stream (`control` or `forward`) to `nodeId`.
   * Sends the matching `*-close` frame automatically when the caller's scope closes.
   */
  readonly openStream: (
    input: OpenNodeStreamInput,
  ) => Effect.Effect<
    NodeMultiplexedStream,
    NodeOfflineError | NodeOwnershipError | NodeStreamClosedError,
    Scope.Scope
  >;
  /**
   * Reserves a fresh, collision-free streamId directly on the authoritative hub connection for
   * `nodeId`, verifying ownership and online status fail-closed.
   */
  readonly reserveResourceTunnelStreamId: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
  }) => Effect.Effect<number, NodeOfflineError | NodeOwnershipError>;
  /**
   * Opens a scoped bidirectional WireGuard datagram channel (`ResourceDatagram` frames) to
   * `nodeId`. Fails closed on offline or owner mismatch and completes `closed` immediately on
   * revocation (`4001`), replacement (`1012`), disconnect, or scope release.
   */
  readonly openResourceTunnel: (
    input: OpenNodeResourceTunnelInput,
  ) => Effect.Effect<
    NodeResourceTunnelChannel,
    NodeOfflineError | NodeOwnershipError | NodeStreamClosedError,
    Scope.Scope
  >;
  readonly subscribeEvents: (
    handler: (envelope: NodeHubEventEnvelope) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class NodeWssClient extends Context.Service<NodeWssClient, NodeWssClientService>()(
  "@sealant/workspaces/nodes/hub/NodeWssClient",
) {}

export interface NodeWssHubService extends NodeWssClientService {
  /**
   * Registers an authenticated outbound node WebSocket and holds until it closes or is replaced.
   * Replaces any earlier connection for the same `nodeId` with close code 1012 and updates the
   * node's online/offline state in storage cleanly.
   */
  readonly attachConnection: (input: AttachNodeConnectionInput) => Effect.Effect<void>;
  /** Immediately closes an active connection for `nodeId` (e.g. close code 4001 on revocation). */
  readonly disconnectNode: (
    nodeId: string,
    code?: number,
    reason?: string,
  ) => Effect.Effect<boolean>;
  /** Returns true when the live node connection currently has an open resource tunnel on `streamId`. */
  readonly isResourceTunnelAttached: (nodeId: string, streamId: number) => Effect.Effect<boolean>;
  readonly sendResourceDatagram: (input: {
    readonly nodeId: string;
    readonly ownerUserId: string;
    readonly organizationId?: string | null;
    readonly streamId: number;
    readonly datagram: Uint8Array;
  }) => Effect.Effect<void, NodeOfflineError | NodeOwnershipError | NodeStreamClosedError>;
  readonly subscribeResourceDatagrams: (
    handler: (envelope: NodeResourceDatagramEnvelope) => Effect.Effect<void>,
  ) => Effect.Effect<void, never, Scope.Scope>;
}

export class NodeWssHub extends Context.Service<NodeWssHub, NodeWssHubService>()(
  "@sealant/workspaces/nodes/hub/NodeWssHub",
) {}
