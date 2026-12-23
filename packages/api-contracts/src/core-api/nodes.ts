/**
 * Paired compute node wire contracts (`mend node`, ADR 0030):
 * - `POST /v1/nodes/pairings`: service-key-protected mint of a short-lived single-use pairing code.
 * - `GET /v1/nodes`: list an owner's paired compute nodes merged with live WSS status.
 * - `GET /v1/nodes/:nodeId`: inspect one owner-scoped paired compute node.
 * - `DELETE /v1/nodes/:nodeId`: revoke credentials and sever any live node WebSocket (4001).
 *
 * Unauthenticated `POST /v1/nodes/pairings/exchange`, binary WSS `GET /v1/nodes/connect`, and
 * node-authenticated `GET /v1/nodes/images/:digest/*` remain raw transport routes.
 */
import { Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import { PersonId } from "./person-id.js";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

export const computeNodeStatusSchema = Schema.Literals(["online", "offline", "revoked"]);
export type ComputeNodeStatusWire = typeof computeNodeStatusSchema.Type;

export const computeNodeRuntimeSchema = Schema.Literals(["docker", "host-vm"]);
export type ComputeNodeRuntimeWire = typeof computeNodeRuntimeSchema.Type;

export const computeNodeScopeSchema = Schema.Literals(["personal", "organization"]);
export type ComputeNodeScopeWire = typeof computeNodeScopeSchema.Type;

export const computeNodeCapabilitiesSchema = Schema.Struct({
  runtimes: Schema.Array(computeNodeRuntimeSchema),
  os: NonEmptyString,
  arch: NonEmptyString,
  cpuCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  memoryBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  diskFreeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedImageDigests: Schema.Array(Schema.String),
  nodeAgentVersion: NonEmptyString,
  memoryAvailableBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  cpuLoad1m: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0))),
  activeWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  maxWorkspaces: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  draining: Schema.optionalKey(Schema.Boolean),
});
export type ComputeNodeCapabilitiesWire = typeof computeNodeCapabilitiesSchema.Type;

export const computeNodeSchema = Schema.Struct({
  id: NonEmptyString,
  ownerUserId: PersonId,
  scope: computeNodeScopeSchema,
  organizationId: Schema.NullOr(NonEmptyString),
  name: NonEmptyString,
  status: computeNodeStatusSchema,
  connected: Schema.Boolean,
  capabilities: Schema.NullOr(computeNodeCapabilitiesSchema),
  lastSeenAt: Schema.NullOr(Schema.String),
  revokedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type ComputeNodeWire = typeof computeNodeSchema.Type;

export const createNodePairingRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  scope: Schema.optionalKey(computeNodeScopeSchema),
  organizationId: Schema.optional(Schema.NullOr(NonEmptyString)),
  name: NonEmptyString,
  ttlSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type CreateNodePairingRequest = typeof createNodePairingRequestSchema.Type;

export const createNodePairingResponseSchema = Schema.Struct({
  pairingId: NonEmptyString,
  ownerUserId: PersonId,
  scope: computeNodeScopeSchema,
  organizationId: Schema.NullOr(NonEmptyString),
  name: NonEmptyString,
  /** Single-use pairing code (`slnt_pair_...`), shown once and never stored in plaintext. */
  code: NonEmptyString,
  expiresAt: Schema.String,
});
export type CreateNodePairingResponse = typeof createNodePairingResponseSchema.Type;

export const listNodesQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  organizationId: Schema.optional(NonEmptyString),
});
export type ListNodesQuery = typeof listNodesQuerySchema.Type;

export const listNodesResponseSchema = Schema.Struct({
  nodes: Schema.Array(computeNodeSchema),
});
export type ListNodesResponse = typeof listNodesResponseSchema.Type;

export const getNodeQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  organizationId: Schema.optional(NonEmptyString),
});
export type GetNodeQuery = typeof getNodeQuerySchema.Type;

export const getNodeResponseSchema = Schema.Struct({
  node: computeNodeSchema,
});
export type GetNodeResponse = typeof getNodeResponseSchema.Type;

export const revokeNodeQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  organizationId: Schema.optional(NonEmptyString),
});
export type RevokeNodeQuery = typeof revokeNodeQuerySchema.Type;

export const revokeNodeResponseSchema = Schema.Struct({
  node: computeNodeSchema,
  disconnected: Schema.Boolean,
});
export type RevokeNodeResponse = typeof revokeNodeResponseSchema.Type;

export const nodeResourceTunnelStatusSchema = Schema.Struct({
  runId: NonEmptyString,
  nodeId: NonEmptyString,
  ownerUserId: PersonId,
  streamId: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  keyGeneration: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  reachSubnet: NonEmptyString,
  aliases: Schema.Array(NonEmptyString),
  gatewayPublicKey: NonEmptyString,
  clientPublicKey: NonEmptyString,
  tunnelCidr: NonEmptyString,
  gatewayIp: NonEmptyString,
  clientIp: NonEmptyString,
  dnsIp: NonEmptyString,
  mtu: Schema.Int.check(Schema.isGreaterThanOrEqualTo(576)),
  attached: Schema.Boolean,
  createdAt: Schema.String,
  rotatedAt: Schema.NullOr(Schema.String),
});
export type NodeResourceTunnelStatusWire = typeof nodeResourceTunnelStatusSchema.Type;

export const listNodeTunnelsResponseSchema = Schema.Struct({
  tunnels: Schema.Array(nodeResourceTunnelStatusSchema),
});
export type ListNodeTunnelsResponse = typeof listNodeTunnelsResponseSchema.Type;

export const getNodeTunnelResponseSchema = Schema.Struct({
  tunnel: nodeResourceTunnelStatusSchema,
});
export type GetNodeTunnelResponse = typeof getNodeTunnelResponseSchema.Type;

export const rotateNodeTunnelKeysResponseSchema = Schema.Struct({
  tunnel: nodeResourceTunnelStatusSchema,
});
export type RotateNodeTunnelKeysResponse = typeof rotateNodeTunnelKeysResponseSchema.Type;

export const closeNodeTunnelResponseSchema = Schema.Struct({
  runId: NonEmptyString,
  nodeId: NonEmptyString,
  closed: Schema.Boolean,
  pending: Schema.Boolean,
});
export type CloseNodeTunnelResponse = typeof closeNodeTunnelResponseSchema.Type;

export const nodeLocalTicketKindSchema = Schema.Literals(["tty", "service", "ssh"]);
export type NodeLocalTicketKind = typeof nodeLocalTicketKindSchema.Type;

/** Registered SSH key identity (`fingerprint` + `algorithm`) authorized for loopback SSH. */
export const nodeLocalTicketSshKeySchema = Schema.Struct({
  fingerprint: NonEmptyString,
  algorithm: NonEmptyString,
});
export type NodeLocalTicketSshKey = typeof nodeLocalTicketSshKeySchema.Type;

/**
 * Push a single-use SHA-256 local attach ticket grant to a paired compute node.
 * Paired nodes hold grants in memory only and MUST drop every pending grant and active loopback
 * connection when their connection to Sealant closes.
 */
export const grantNodeLocalTicketRequestSchema = Schema.Struct({
  ticketId: NonEmptyString,
  ticketHash: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  kind: nodeLocalTicketKindSchema,
  runId: NonEmptyString,
  workspaceId: NonEmptyString,
  /** Caller-owned external session identifier (for example, a Mend session id). */
  clientSessionId: NonEmptyString,
  target: NonEmptyString,
  expiresAt: NonEmptyString,
  /** Optional Sealant PTY session id inside the workspace (`kind: "tty"`). */
  sessionId: Schema.optionalKey(NonEmptyString),
  leaseExpiresAt: Schema.optionalKey(NonEmptyString),
  allowedSshKeys: Schema.optionalKey(Schema.Array(nodeLocalTicketSshKeySchema)),
});
export type GrantNodeLocalTicketRequest = typeof grantNodeLocalTicketRequestSchema.Type;

export const grantNodeLocalTicketResponseSchema = Schema.Struct({
  accepted: Schema.Literal(true),
  ticketId: NonEmptyString,
  nodeId: NonEmptyString,
});
export type GrantNodeLocalTicketResponse = typeof grantNodeLocalTicketResponseSchema.Type;

export const renewNodeLocalTicketRequestSchema = Schema.Struct({
  ticketId: NonEmptyString,
  leaseExpiresAt: NonEmptyString,
});
export type RenewNodeLocalTicketRequest = typeof renewNodeLocalTicketRequestSchema.Type;

export const renewNodeLocalTicketResponseSchema = Schema.Struct({
  renewed: Schema.Boolean,
  ticketId: NonEmptyString,
  nodeId: NonEmptyString,
});
export type RenewNodeLocalTicketResponse = typeof renewNodeLocalTicketResponseSchema.Type;

/**
 * Revoke pending grants and active loopback connections on a paired compute node.
 * Multiple selectors combine with logical AND; pass `all: true` to revoke every ticket on the
 * node. At least one selector or `all: true` is required. Paired nodes MUST also drop all local
 * grants when their connection to Sealant closes.
 */
export const revokeNodeLocalTicketsRequestSchema = Schema.Struct({
  all: Schema.optionalKey(Schema.Literal(true)),
  ticketId: Schema.optionalKey(NonEmptyString),
  workspaceId: Schema.optionalKey(NonEmptyString),
  /** Optional Sealant PTY session id filter. */
  sessionId: Schema.optionalKey(NonEmptyString),
  /** Optional caller-owned external session id filter. */
  clientSessionId: Schema.optionalKey(NonEmptyString),
  sshKeyFingerprint: Schema.optionalKey(NonEmptyString),
  reason: Schema.optionalKey(NonEmptyString),
});
export type RevokeNodeLocalTicketsRequest = typeof revokeNodeLocalTicketsRequestSchema.Type;

export const revokeNodeLocalTicketsResponseSchema = Schema.Struct({
  nodeId: NonEmptyString,
  revokedCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  online: Schema.Boolean,
});
export type RevokeNodeLocalTicketsResponse = typeof revokeNodeLocalTicketsResponseSchema.Type;

/** Maximum raw byte size of a single preservation export transferred from a paired node. */
export const MAX_NODE_PRESERVATION_EXPORT_BYTES = 2 * 1024 * 1024;
/** Maximum number of changed file paths carried in a preservation metadata payload. */
export const MAX_NODE_PRESERVATION_CHANGED_FILES = 500;
/** Maximum character length of a preservation summary string. */
export const MAX_NODE_PRESERVATION_SUMMARY_CHARS = 4096;

/** Safe identifier for a node-local fenced preservation snapshot (no dots or path separators). */
export const nodePreservationIdSchema = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/),
);
export type NodePreservationId = typeof nodePreservationIdSchema.Type;

export const nodeFenceNoticeOutcomeSchema = Schema.Literals([
  "cleaned",
  "preserved",
  "not-found",
  "offline",
]);
export type NodeFenceNoticeOutcome = typeof nodeFenceNoticeOutcomeSchema.Type;

/**
 * Notify a paired compute node that a workspace/run has been fenced by another executor.
 * The node stops any matching container/VM while preserving its writable layer, checks for
 * unsaved edits, auto-cleans if clean, or retains a bounded local preservation snapshot.
 */
export const sendNodeFenceNoticeRequestSchema = Schema.Struct({
  workspaceId: NonEmptyString,
  runId: Schema.optionalKey(NonEmptyString),
  worktreeId: Schema.optionalKey(NonEmptyString),
  fencedEpoch: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  baseCaptureN: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(-1))),
  baseCommitSha: Schema.optionalKey(NonEmptyString),
  reason: Schema.optionalKey(NonEmptyString),
});
export type SendNodeFenceNoticeRequest = typeof sendNodeFenceNoticeRequestSchema.Type;

export const sendNodeFenceNoticeResponseSchema = Schema.Struct({
  nodeId: NonEmptyString,
  online: Schema.Boolean,
  outcome: nodeFenceNoticeOutcomeSchema,
  hasUnsavedChanges: Schema.Boolean,
  preservationId: Schema.optionalKey(nodePreservationIdSchema),
  changedFileCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  changedFiles: Schema.optionalKey(
    Schema.Array(NonEmptyString).check(Schema.isMaxLength(MAX_NODE_PRESERVATION_CHANGED_FILES)),
  ),
  byteSize: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  summary: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_NODE_PRESERVATION_SUMMARY_CHARS)),
  ),
  baseCommitSha: Schema.optionalKey(NonEmptyString),
});
export type SendNodeFenceNoticeResponse = typeof sendNodeFenceNoticeResponseSchema.Type;

export const nodePreservationExportFormatSchema = Schema.Literals(["git-patch", "git-bundle"]);
export type NodePreservationExportFormat = typeof nodePreservationExportFormatSchema.Type;

export const exportNodePreservationRequestSchema = Schema.Struct({
  maxBytes: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(1024),
      Schema.isLessThanOrEqualTo(MAX_NODE_PRESERVATION_EXPORT_BYTES),
    ),
  ),
});
export type ExportNodePreservationRequest = typeof exportNodePreservationRequestSchema.Type;

export const exportNodePreservationResponseSchema = Schema.Struct({
  nodeId: NonEmptyString,
  online: Schema.Boolean,
  found: Schema.Boolean,
  preservationId: nodePreservationIdSchema,
  format: Schema.optionalKey(nodePreservationExportFormatSchema),
  encoding: Schema.optionalKey(Schema.Literal("base64")),
  data: Schema.optionalKey(Schema.String),
  byteSize: Schema.optionalKey(
    Schema.Int.check(
      Schema.isGreaterThanOrEqualTo(0),
      Schema.isLessThanOrEqualTo(MAX_NODE_PRESERVATION_EXPORT_BYTES),
    ),
  ),
  changedFiles: Schema.optionalKey(
    Schema.Array(NonEmptyString).check(Schema.isMaxLength(MAX_NODE_PRESERVATION_CHANGED_FILES)),
  ),
  baseCommitSha: Schema.optionalKey(NonEmptyString),
  summary: Schema.optionalKey(
    Schema.String.check(Schema.isMaxLength(MAX_NODE_PRESERVATION_SUMMARY_CHARS)),
  ),
});
export type ExportNodePreservationResponse = typeof exportNodePreservationResponseSchema.Type;

export const discardNodePreservationResponseSchema = Schema.Struct({
  nodeId: NonEmptyString,
  online: Schema.Boolean,
  discarded: Schema.Boolean,
  preservationId: nodePreservationIdSchema,
});
export type DiscardNodePreservationResponse = typeof discardNodePreservationResponseSchema.Type;

export class NodeServiceUnavailableError extends Schema.TaggedError<NodeServiceUnavailableError>()(
  "NodeServiceUnavailableError",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {
  get isRetryable(): true {
    return true;
  }
}

export class NodeBadRequestError extends Schema.TaggedError<NodeBadRequestError>()(
  "NodeBadRequestError",
  { message: Schema.String },
  { httpApiStatus: 400 },
) {}

export class NodeUnauthorizedError extends Schema.TaggedError<NodeUnauthorizedError>()(
  "NodeUnauthorizedError",
  { message: Schema.String },
  { httpApiStatus: 401 },
) {}

export class NodeNotFoundError extends Schema.TaggedError<NodeNotFoundError>()(
  "NodeNotFoundError",
  { message: Schema.String },
  { httpApiStatus: 404 },
) {}

export class NodeInternalServerError extends Schema.TaggedError<NodeInternalServerError>()(
  "NodeInternalServerError",
  { message: Schema.String },
  { httpApiStatus: 500 },
) {
  get isRetryable(): true {
    return true;
  }
}

const nodeIdParams = Schema.Struct({ nodeId: NonEmptyString });
const nodeTunnelParams = Schema.Struct({ nodeId: NonEmptyString, runId: NonEmptyString });
const nodePreservationParams = Schema.Struct({
  nodeId: NonEmptyString,
  preservationId: nodePreservationIdSchema,
});
const nodeOwnerQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
  organizationId: Schema.optional(NonEmptyString),
});

export const NodesGroup = HttpApiGroup.make("nodes")
  .add(
    HttpApiEndpoint.post("createNodePairing", "/pairings", {
      payload: createNodePairingRequestSchema,
      success: createNodePairingResponseSchema.pipe(HttpApiSchema.status(201)),
      error: [NodeBadRequestError, NodeUnauthorizedError, NodeInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("listNodes", "/", {
      query: listNodesQuerySchema,
      success: listNodesResponseSchema,
      error: [NodeBadRequestError, NodeUnauthorizedError, NodeInternalServerError],
    }),
  )
  .add(
    HttpApiEndpoint.get("getNode", "/:nodeId", {
      params: nodeIdParams,
      query: getNodeQuerySchema,
      success: getNodeResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.delete("revokeNode", "/:nodeId", {
      params: nodeIdParams,
      query: revokeNodeQuerySchema,
      success: revokeNodeResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("listNodeTunnels", "/:nodeId/tunnels", {
      params: nodeIdParams,
      query: nodeOwnerQuerySchema,
      success: listNodeTunnelsResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.get("getNodeTunnel", "/:nodeId/tunnels/:runId", {
      params: nodeTunnelParams,
      query: nodeOwnerQuerySchema,
      success: getNodeTunnelResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("rotateNodeTunnelKeys", "/:nodeId/tunnels/:runId/rotate", {
      params: nodeTunnelParams,
      query: nodeOwnerQuerySchema,
      success: rotateNodeTunnelKeysResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.delete("closeNodeTunnel", "/:nodeId/tunnels/:runId", {
      params: nodeTunnelParams,
      query: nodeOwnerQuerySchema,
      success: closeNodeTunnelResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("grantNodeLocalTicket", "/:nodeId/local-tickets/grant", {
      params: nodeIdParams,
      query: nodeOwnerQuerySchema,
      payload: grantNodeLocalTicketRequestSchema,
      success: grantNodeLocalTicketResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("renewNodeLocalTicket", "/:nodeId/local-tickets/renew", {
      params: nodeIdParams,
      query: nodeOwnerQuerySchema,
      payload: renewNodeLocalTicketRequestSchema,
      success: renewNodeLocalTicketResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("revokeNodeLocalTickets", "/:nodeId/local-tickets/revoke", {
      params: nodeIdParams,
      query: nodeOwnerQuerySchema,
      payload: revokeNodeLocalTicketsRequestSchema,
      success: revokeNodeLocalTicketsResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post("sendNodeFenceNotice", "/:nodeId/fence-notice", {
      params: nodeIdParams,
      query: nodeOwnerQuerySchema,
      payload: sendNodeFenceNoticeRequestSchema,
      success: sendNodeFenceNoticeResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .add(
    HttpApiEndpoint.post(
      "exportNodePreservation",
      "/:nodeId/preservations/:preservationId/export",
      {
        params: nodePreservationParams,
        query: nodeOwnerQuerySchema,
        payload: exportNodePreservationRequestSchema,
        success: exportNodePreservationResponseSchema,
        error: [
          NodeBadRequestError,
          NodeUnauthorizedError,
          NodeNotFoundError,
          NodeServiceUnavailableError,
          NodeInternalServerError,
        ],
      },
    ),
  )
  .add(
    HttpApiEndpoint.delete("discardNodePreservation", "/:nodeId/preservations/:preservationId", {
      params: nodePreservationParams,
      query: nodeOwnerQuerySchema,
      success: discardNodePreservationResponseSchema,
      error: [
        NodeBadRequestError,
        NodeUnauthorizedError,
        NodeNotFoundError,
        NodeServiceUnavailableError,
        NodeInternalServerError,
      ],
    }),
  )
  .annotate(OpenApi.Description, "Owner-scoped paired personal compute nodes (mend node).");
