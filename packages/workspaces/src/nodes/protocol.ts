import { computeNodeRuntimeValues } from "@sealant/db";
import { Schema } from "effect";

/** Wire protocol version carried in every binary frame header on `/v1/nodes/connect`. */
export const NODE_PROTOCOL_VERSION = 1 as const;

/** WebSocket subprotocol negotiated by paired compute nodes (`mend node`). */
export const NODE_WS_SUBPROTOCOL = "sealant.node.v1" as const;

/** Fixed binary frame header: version(1) + kind(1) + flags(1) + reserved(1) + streamId(4 BE). */
export const NODE_FRAME_HEADER_BYTES = 8 as const;

/** Hard cap on any single binary frame payload (4 MiB), enforced before decoding/allocation. */
export const NODE_MAX_FRAME_PAYLOAD_BYTES = 4 * 1024 * 1024;

/** Binary frame kind byte values for multiplexed node WSS channels (ADR 0030 §4.A). */
export const NodeFrameKindCode = {
  RpcRequest: 1,
  RpcResponse: 2,
  Event: 3,
  ControlOpen: 4,
  ControlData: 5,
  ControlClose: 6,
  ForwardOpen: 7,
  ForwardData: 8,
  ForwardClose: 9,
  ResourceDatagram: 10,
} as const;

export type NodeFrameKind =
  | "rpc-request"
  | "rpc-response"
  | "event"
  | "control-open"
  | "control-data"
  | "control-close"
  | "forward-open"
  | "forward-data"
  | "forward-close"
  | "resource-datagram";

const KIND_ENTRIES: ReadonlyArray<readonly [NodeFrameKind, number]> = [
  ["rpc-request", NodeFrameKindCode.RpcRequest],
  ["rpc-response", NodeFrameKindCode.RpcResponse],
  ["event", NodeFrameKindCode.Event],
  ["control-open", NodeFrameKindCode.ControlOpen],
  ["control-data", NodeFrameKindCode.ControlData],
  ["control-close", NodeFrameKindCode.ControlClose],
  ["forward-open", NodeFrameKindCode.ForwardOpen],
  ["forward-data", NodeFrameKindCode.ForwardData],
  ["forward-close", NodeFrameKindCode.ForwardClose],
  ["resource-datagram", NodeFrameKindCode.ResourceDatagram],
];

const KIND_TO_CODE: Readonly<Record<NodeFrameKind, number>> = {
  "rpc-request": NodeFrameKindCode.RpcRequest,
  "rpc-response": NodeFrameKindCode.RpcResponse,
  event: NodeFrameKindCode.Event,
  "control-open": NodeFrameKindCode.ControlOpen,
  "control-data": NodeFrameKindCode.ControlData,
  "control-close": NodeFrameKindCode.ControlClose,
  "forward-open": NodeFrameKindCode.ForwardOpen,
  "forward-data": NodeFrameKindCode.ForwardData,
  "forward-close": NodeFrameKindCode.ForwardClose,
  "resource-datagram": NodeFrameKindCode.ResourceDatagram,
};

const CODE_TO_KIND: ReadonlyMap<number, NodeFrameKind> = new Map(
  KIND_ENTRIES.map(([kind, code]) => [code, kind]),
);

export interface NodeFrame {
  readonly kind: NodeFrameKind;
  readonly streamId: number;
  readonly flags?: number;
  readonly payload: Uint8Array;
}

export class NodeFrameDecodeError extends Schema.TaggedError<NodeFrameDecodeError>()(
  "NodeFrameDecodeError",
  {
    reason: Schema.Literals([
      "truncated-header",
      "unsupported-version",
      "unknown-kind",
      "payload-too-large",
      "invalid-stream-id",
    ]),
    message: Schema.String,
  },
) {}

/** Encodes a multiplexed binary frame. Throws only on caller bugs (negative/overflow streamId). */
export const encodeNodeFrame = (frame: NodeFrame): Uint8Array => {
  if (frame.payload.byteLength > NODE_MAX_FRAME_PAYLOAD_BYTES) {
    throw new RangeError(
      `Node frame payload (${frame.payload.byteLength} bytes) exceeds ${NODE_MAX_FRAME_PAYLOAD_BYTES} bytes.`,
    );
  }
  if (!Number.isInteger(frame.streamId) || frame.streamId < 0 || frame.streamId > 0xffff_ffff) {
    throw new RangeError(`Invalid node stream id: ${String(frame.streamId)}`);
  }
  const out = new Uint8Array(NODE_FRAME_HEADER_BYTES + frame.payload.byteLength);
  const view = new DataView(out.buffer, out.byteOffset, NODE_FRAME_HEADER_BYTES);
  view.setUint8(0, NODE_PROTOCOL_VERSION);
  view.setUint8(1, KIND_TO_CODE[frame.kind]);
  view.setUint8(2, (frame.flags ?? 0) & 0xff);
  view.setUint8(3, 0);
  view.setUint32(4, frame.streamId, false);
  out.set(frame.payload, NODE_FRAME_HEADER_BYTES);
  return out;
};

/** Decodes a multiplexed binary frame, failing closed on malformed or oversized input. */
export const decodeNodeFrame = (
  raw: Uint8Array,
):
  | { readonly ok: true; readonly frame: NodeFrame }
  | { readonly ok: false; readonly error: NodeFrameDecodeError } => {
  if (raw.byteLength < NODE_FRAME_HEADER_BYTES) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "truncated-header",
        message: `Expected at least ${NODE_FRAME_HEADER_BYTES} header bytes, got ${raw.byteLength}.`,
      }),
    };
  }
  const payloadLength = raw.byteLength - NODE_FRAME_HEADER_BYTES;
  if (payloadLength > NODE_MAX_FRAME_PAYLOAD_BYTES) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "payload-too-large",
        message: `Node frame payload (${payloadLength} bytes) exceeds ${NODE_MAX_FRAME_PAYLOAD_BYTES} bytes.`,
      }),
    };
  }
  const view = new DataView(raw.buffer, raw.byteOffset, NODE_FRAME_HEADER_BYTES);
  const version = view.getUint8(0);
  if (version !== NODE_PROTOCOL_VERSION) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "unsupported-version",
        message: `Unsupported node protocol version ${version}.`,
      }),
    };
  }
  const kind = CODE_TO_KIND.get(view.getUint8(1));
  if (kind === undefined) {
    return {
      ok: false,
      error: new NodeFrameDecodeError({
        reason: "unknown-kind",
        message: `Unknown node frame kind ${view.getUint8(1)}.`,
      }),
    };
  }
  const flags = view.getUint8(2);
  const streamId = view.getUint32(4, false);
  const payload = raw.subarray(NODE_FRAME_HEADER_BYTES);
  return { ok: true, frame: { kind, streamId, flags, payload } };
};

export const nodeRuntimeSchema = Schema.Literals(computeNodeRuntimeValues);
export type NodeRuntime = typeof nodeRuntimeSchema.Type;

export const nodeCapabilitiesSchema = Schema.Struct({
  runtimes: Schema.Array(nodeRuntimeSchema),
  os: Schema.NonEmptyString,
  arch: Schema.NonEmptyString,
  cpuCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  memoryBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  diskFreeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedImageDigests: Schema.Array(Schema.String),
  nodeAgentVersion: Schema.NonEmptyString,
  memoryAvailableBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cpuLoad1m: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  activeWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  draining: Schema.optionalKey(Schema.Boolean),
});
export type NodeCapabilities = typeof nodeCapabilitiesSchema.Type;

export const nodeResourceTunnelConfigureParamsSchema = Schema.Struct({
  format: Schema.Literal("sealant-node-resource-tunnel-v1"),
  runId: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  tunnelCidr: Schema.NonEmptyString,
  gatewayIp: Schema.NonEmptyString,
  clientIp: Schema.NonEmptyString,
  dnsIp: Schema.NonEmptyString,
  mtu: Schema.Int.check(Schema.isGreaterThanOrEqualTo(576), Schema.isLessThanOrEqualTo(9000)),
  keepaliveSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  gatewayPublicKey: Schema.NonEmptyString,
  clientPublicKey: Schema.NonEmptyString,
  clientPrivateKey: Schema.NonEmptyString,
  reachSubnet: Schema.NonEmptyString,
  allowedIps: Schema.Array(Schema.NonEmptyString),
  aliases: Schema.Array(Schema.String),
});
export type NodeResourceTunnelConfigureParams = typeof nodeResourceTunnelConfigureParamsSchema.Type;

export const nodeResourceTunnelConfigureAckSchema = Schema.Struct({
  accepted: Schema.Literal(true),
  runId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type NodeResourceTunnelConfigureAck = typeof nodeResourceTunnelConfigureAckSchema.Type;

export const nodeResourceTunnelTeardownParamsSchema = Schema.Struct({
  runId: Schema.NonEmptyString,
  nodeId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
});
export type NodeResourceTunnelTeardownParams = typeof nodeResourceTunnelTeardownParamsSchema.Type;

export const nodeResourceTunnelTeardownAckSchema = Schema.Struct({
  tornDown: Schema.Boolean,
  runId: Schema.NonEmptyString,
  streamId: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(0x7fff_ffff),
  ),
});
export type NodeResourceTunnelTeardownAck = typeof nodeResourceTunnelTeardownAckSchema.Type;

export const nodeLocalTicketKindSchema = Schema.Literals(["tty", "service", "ssh"]);
export type NodeLocalTicketKind = typeof nodeLocalTicketKindSchema.Type;

/** Registered SSH key identity forwarded to a paired node for loopback SSH authentication. */
export const nodeLocalTicketSshKeySchema = Schema.Struct({
  fingerprint: Schema.NonEmptyString,
  algorithm: Schema.NonEmptyString,
});
export type NodeLocalTicketSshKey = typeof nodeLocalTicketSshKeySchema.Type;

/**
 * Push a single-use SHA-256 local attach ticket grant to a connected paired compute node.
 * Paired nodes MUST keep grants in memory only and drop all pending grants and active loopback
 * connections whenever their WSS connection closes (disconnect, `1012` replacement, or `4001`).
 */
export const nodeLocalTicketGrantParamsSchema = Schema.Struct({
  ticketId: Schema.NonEmptyString,
  ticketHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  kind: nodeLocalTicketKindSchema,
  runId: Schema.NonEmptyString,
  workspaceId: Schema.NonEmptyString,
  /** Caller-owned external session identifier (for example, a Mend session id). */
  clientSessionId: Schema.NonEmptyString,
  target: Schema.NonEmptyString,
  expiresAt: Schema.NonEmptyString,
  /** Optional Sealant PTY session id inside the workspace (`kind: "tty"`). */
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
  leaseExpiresAt: Schema.optionalKey(Schema.NonEmptyString),
  allowedSshKeys: Schema.optionalKey(Schema.Array(nodeLocalTicketSshKeySchema)),
});
export type NodeLocalTicketGrantParams = typeof nodeLocalTicketGrantParamsSchema.Type;

export const nodeLocalTicketGrantAckSchema = Schema.Struct({
  accepted: Schema.Literal(true),
  ticketId: Schema.NonEmptyString,
});
export type NodeLocalTicketGrantAck = typeof nodeLocalTicketGrantAckSchema.Type;

export const nodeLocalTicketRenewParamsSchema = Schema.Struct({
  ticketId: Schema.NonEmptyString,
  leaseExpiresAt: Schema.NonEmptyString,
});
export type NodeLocalTicketRenewParams = typeof nodeLocalTicketRenewParamsSchema.Type;

export const nodeLocalTicketRenewAckSchema = Schema.Struct({
  renewed: Schema.Boolean,
  ticketId: Schema.NonEmptyString,
});
export type NodeLocalTicketRenewAck = typeof nodeLocalTicketRenewAckSchema.Type;

/**
 * Revoke pending grants and active loopback connections on a paired compute node.
 * Multiple selector fields combine with logical AND; set `all: true` to revoke every local ticket
 * held by the node. Paired nodes MUST also drop all local grants when their WSS connection closes.
 */
export const nodeLocalTicketRevokeParamsSchema = Schema.Struct({
  all: Schema.optionalKey(Schema.Literal(true)),
  ticketId: Schema.optionalKey(Schema.NonEmptyString),
  workspaceId: Schema.optionalKey(Schema.NonEmptyString),
  /** Optional Sealant PTY session id filter. */
  sessionId: Schema.optionalKey(Schema.NonEmptyString),
  /** Optional caller-owned external session id filter. */
  clientSessionId: Schema.optionalKey(Schema.NonEmptyString),
  sshKeyFingerprint: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.optionalKey(Schema.NonEmptyString),
});
export type NodeLocalTicketRevokeParams = typeof nodeLocalTicketRevokeParamsSchema.Type;

export const nodeLocalTicketRevokeAckSchema = Schema.Struct({
  revokedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
export type NodeLocalTicketRevokeAck = typeof nodeLocalTicketRevokeAckSchema.Type;

/** Maximum raw byte size of a single preservation export transferred over the node WSS frame. */
export const MAX_NODE_PRESERVATION_EXPORT_BYTES = 2 * 1024 * 1024;
/** Maximum number of changed file paths carried in a preservation metadata payload. */
export const MAX_NODE_PRESERVATION_CHANGED_FILES = 500;
/** Maximum character length of a preservation summary string. */
export const MAX_NODE_PRESERVATION_SUMMARY_CHARS = 4096;

/** Strict safe identifier for a node-local fenced preservation snapshot (no dots or slashes). */
export const nodePreservationIdSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
);
export type NodePreservationId = typeof nodePreservationIdSchema.Type;

/**
 * Notify a connected paired compute node that a workspace/run has been fenced by another
 * executor. The node stops any matching local container/VM while preserving its writable layer,
 * inspects whether unsaved edits remain, cleans up silently if clean, or retains a bounded local
 * preservation snapshot and returns its metadata.
 */
export const nodeFenceNoticeParamsSchema = Schema.Struct({
  workspaceId: Schema.NonEmptyString,
  runId: Schema.optionalKey(Schema.NonEmptyString),
  worktreeId: Schema.optionalKey(Schema.NonEmptyString),
  fencedEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  baseCaptureN: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  baseCommitSha: Schema.optionalKey(Schema.NonEmptyString),
  reason: Schema.optionalKey(Schema.NonEmptyString),
});
export type NodeFenceNoticeParams = typeof nodeFenceNoticeParamsSchema.Type;

export const nodeFenceNoticeOutcomeSchema = Schema.Literals(["cleaned", "preserved", "not-found"]);
export type NodeFenceNoticeOutcome = typeof nodeFenceNoticeOutcomeSchema.Type;

export const nodeFenceNoticeAckSchema = Schema.Struct({
  outcome: nodeFenceNoticeOutcomeSchema,
  hasUnsavedChanges: Schema.Boolean,
  preservationId: Schema.optionalKey(nodePreservationIdSchema),
  changedFileCount: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100_000)),
  ),
  changedFiles: Schema.optionalKey(
    Schema.Array(Schema.NonEmptyString).check(
      Schema.isMaxLength(MAX_NODE_PRESERVATION_CHANGED_FILES),
    ),
  ),
  byteSize: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  summary: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_NODE_PRESERVATION_SUMMARY_CHARS)),
  ),
  baseCommitSha: Schema.optionalKey(Schema.NonEmptyString),
});
export type NodeFenceNoticeAck = typeof nodeFenceNoticeAckSchema.Type;

export const nodePreservationExportFormatSchema = Schema.Literals(["git-patch", "git-bundle"]);
export type NodePreservationExportFormat = typeof nodePreservationExportFormatSchema.Type;

export const nodePreservationExportParamsSchema = Schema.Struct({
  preservationId: nodePreservationIdSchema,
  maxBytes: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1024),
      Schema.isLessThanOrEqualTo(MAX_NODE_PRESERVATION_EXPORT_BYTES),
    ),
  ),
});
export type NodePreservationExportParams = typeof nodePreservationExportParamsSchema.Type;

export const nodePreservationExportAckSchema = Schema.Union([
  Schema.Struct({
    found: Schema.Literal(false),
  }),
  Schema.Struct({
    found: Schema.Literal(true),
    preservationId: nodePreservationIdSchema,
    format: nodePreservationExportFormatSchema,
    encoding: Schema.Literal("base64"),
    data: Schema.String,
    byteSize: Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(MAX_NODE_PRESERVATION_EXPORT_BYTES),
    ),
    changedFiles: Schema.Array(Schema.NonEmptyString).check(
      Schema.isMaxLength(MAX_NODE_PRESERVATION_CHANGED_FILES),
    ),
    baseCommitSha: Schema.optionalKey(Schema.NonEmptyString),
    summary: Schema.optionalKey(
      Schema.String.check(Schema.isMaxLength(MAX_NODE_PRESERVATION_SUMMARY_CHARS)),
    ),
  }),
]);
export type NodePreservationExportAck = typeof nodePreservationExportAckSchema.Type;

export const nodePreservationDiscardParamsSchema = Schema.Struct({
  preservationId: nodePreservationIdSchema,
});
export type NodePreservationDiscardParams = typeof nodePreservationDiscardParamsSchema.Type;

export const nodePreservationDiscardAckSchema = Schema.Struct({
  discarded: Schema.Boolean,
  preservationId: nodePreservationIdSchema,
});
export type NodePreservationDiscardAck = typeof nodePreservationDiscardAckSchema.Type;

export const nodeRpcRequestSchema = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("resource-tunnel.configure"),
    params: nodeResourceTunnelConfigureParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("resource-tunnel.teardown"),
    params: nodeResourceTunnelTeardownParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("local-ticket.grant"),
    params: nodeLocalTicketGrantParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("local-ticket.renew"),
    params: nodeLocalTicketRenewParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("local-ticket.revoke"),
    params: nodeLocalTicketRevokeParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("fence-notice"),
    params: nodeFenceNoticeParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("preservation.export"),
    params: nodePreservationExportParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literal("preservation.discard"),
    params: nodePreservationDiscardParamsSchema,
  }),
  Schema.Struct({
    method: Schema.Literals(["capabilities", "launch", "stop", "inspect", "recover", "locate"]),
    params: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  }),
]);
export type NodeRpcRequest = typeof nodeRpcRequestSchema.Type;

export const nodeRpcResponseSchema = Schema.Union([
  Schema.Struct({
    ok: Schema.Literal(true),
    result: Schema.Unknown,
  }),
  Schema.Struct({
    ok: Schema.Literal(false),
    code: Schema.NonEmptyString,
    message: Schema.String,
  }),
]);
export type NodeRpcResponse = typeof nodeRpcResponseSchema.Type;

export const nodeEventSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("heartbeat"),
    capabilities: Schema.optionalKey(nodeCapabilitiesSchema),
  }),
  Schema.Struct({
    type: Schema.Literal("runtime-exit"),
    resourceId: Schema.NonEmptyString,
    state: Schema.Literals(["exited", "missing"]),
    exitCode: Schema.optionalKey(Schema.Int),
    detail: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("image-cache-updated"),
    cachedImageDigests: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal("fenced-preservation"),
    runId: Schema.NonEmptyString,
    worktreeId: Schema.NonEmptyString,
    hasUnsavedChanges: Schema.Boolean,
    summary: Schema.optionalKey(Schema.String),
  }),
]);
export type NodeEvent = typeof nodeEventSchema.Type;

export const nodeControlOpenSchema = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  runId: Schema.NonEmptyString,
});
export type NodeControlOpen = typeof nodeControlOpenSchema.Type;

export const nodeForwardOpenSchema = Schema.Struct({
  resourceId: Schema.NonEmptyString,
  port: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(65535)),
  host: Schema.optionalKey(Schema.NonEmptyString),
  protocol: Schema.Literals(["tcp", "udp"]),
});
export type NodeForwardOpen = typeof nodeForwardOpenSchema.Type;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const encodeJsonPayload = (value: unknown): Uint8Array =>
  textEncoder.encode(JSON.stringify(value));

export const decodeJsonPayload = (payload: Uint8Array): unknown =>
  JSON.parse(textDecoder.decode(payload));
