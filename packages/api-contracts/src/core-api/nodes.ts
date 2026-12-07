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

export const computeNodeCapabilitiesSchema = Schema.Struct({
  runtimes: Schema.Array(computeNodeRuntimeSchema),
  os: NonEmptyString,
  arch: NonEmptyString,
  cpuCount: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  memoryBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  diskFreeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  cachedImageDigests: Schema.Array(Schema.String),
  nodeAgentVersion: NonEmptyString,
});
export type ComputeNodeCapabilitiesWire = typeof computeNodeCapabilitiesSchema.Type;

export const computeNodeSchema = Schema.Struct({
  id: NonEmptyString,
  ownerUserId: PersonId,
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
  organizationId: Schema.optional(Schema.NullOr(NonEmptyString)),
  name: NonEmptyString,
  ttlSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type CreateNodePairingRequest = typeof createNodePairingRequestSchema.Type;

export const createNodePairingResponseSchema = Schema.Struct({
  pairingId: NonEmptyString,
  ownerUserId: PersonId,
  organizationId: Schema.NullOr(NonEmptyString),
  name: NonEmptyString,
  /** Single-use pairing code (`slnt_pair_...`), shown once and never stored in plaintext. */
  code: NonEmptyString,
  expiresAt: Schema.String,
});
export type CreateNodePairingResponse = typeof createNodePairingResponseSchema.Type;

export const listNodesQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type ListNodesQuery = typeof listNodesQuerySchema.Type;

export const listNodesResponseSchema = Schema.Struct({
  nodes: Schema.Array(computeNodeSchema),
});
export type ListNodesResponse = typeof listNodesResponseSchema.Type;

export const getNodeQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type GetNodeQuery = typeof getNodeQuerySchema.Type;

export const getNodeResponseSchema = Schema.Struct({
  node: computeNodeSchema,
});
export type GetNodeResponse = typeof getNodeResponseSchema.Type;

export const revokeNodeQuerySchema = Schema.Struct({
  ownerUserId: PersonId,
});
export type RevokeNodeQuery = typeof revokeNodeQuerySchema.Type;

export const revokeNodeResponseSchema = Schema.Struct({
  node: computeNodeSchema,
  disconnected: Schema.Boolean,
});
export type RevokeNodeResponse = typeof revokeNodeResponseSchema.Type;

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
  .annotate(OpenApi.Description, "Owner-scoped paired personal compute nodes (mend node).");
