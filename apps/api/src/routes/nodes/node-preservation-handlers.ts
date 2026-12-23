/**
 * Owner-scoped paired-node fence notice and preservation RPC handlers (`/v1/nodes/:nodeId/...`).
 *
 * Extracted from `nodes.http-api.ts` so each handler module stays small and single-concern.
 */
import {
  MAX_NODE_PRESERVATION_EXPORT_BYTES,
  NodeBadRequestError,
  NodeInternalServerError,
  NodeNotFoundError as ContractNodeNotFoundError,
  NodeServiceUnavailableError,
  NodeUnauthorizedError,
  type ExportNodePreservationRequest,
  type SendNodeFenceNoticeRequest,
} from "@sealant/api-contracts";
import {
  nodeFenceNoticeAckSchema,
  nodePreservationDiscardAckSchema,
  nodePreservationExportAckSchema,
  NodeNotFoundError,
  NodeOwnershipError,
  NodePairingService,
  NodeRpcError,
  NodeRpcTimeoutError,
  NodeWssHub,
  type NodeHubCallError,
  type NodeRpcRequest,
} from "@sealant/workspaces";
import { Duration, Effect, Option, Schema } from "effect";

import { requireServiceKeyOr } from "../../services/service-principals.js";

const requireServiceKey = requireServiceKeyOr(
  () => new NodeUnauthorizedError({ message: "This route requires a service key." }),
);

const FENCE_NOTICE_RPC_TIMEOUT = Duration.seconds(30);
const PRESERVATION_EXPORT_RPC_TIMEOUT = Duration.seconds(30);
const PRESERVATION_DISCARD_RPC_TIMEOUT = Duration.seconds(15);
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const decodeFenceNoticeAck = Schema.decodeUnknownOption(nodeFenceNoticeAckSchema);
const decodePreservationExportAck = Schema.decodeUnknownOption(nodePreservationExportAckSchema);
const decodePreservationDiscardAck = Schema.decodeUnknownOption(nodePreservationDiscardAckSchema);

const assertOwnedNode = (nodeId: string, ownerUserId: string, organizationId?: string) =>
  Effect.gen(function* () {
    const pairing = yield* NodePairingService;
    return yield* pairing
      .assertNodeOwner({
        nodeId,
        ownerUserId,
        ...(organizationId === undefined ? {} : { organizationId }),
      })
      .pipe(
        Effect.mapError((failure) =>
          failure instanceof NodeNotFoundError
            ? new ContractNodeNotFoundError({ message: failure.message })
            : new NodeInternalServerError({ message: failure.message }),
        ),
      );
  });

const callNodePreservationRpc = (options: {
  readonly nodeId: string;
  readonly nodeStatus: "online" | "offline" | "revoked";
  readonly activeConnectionId: string | null;
  readonly ownerUserId: string;
  readonly organizationId?: string | undefined;
  readonly timeout: Duration.Duration;
  readonly request: NodeRpcRequest;
  readonly offlineReplicaMessage: string;
  readonly internalErrorMessage: string;
}) =>
  Effect.gen(function* () {
    const hub = yield* NodeWssHub;
    return yield* hub
      .callRpc({
        nodeId: options.nodeId,
        ownerUserId: options.ownerUserId,
        ...(options.organizationId === undefined ? {} : { organizationId: options.organizationId }),
        timeout: options.timeout,
        request: options.request,
      })
      .pipe(
        Effect.map((ack) => ({ online: true as const, ack })),
        Effect.catchTag("NodeOfflineError", () =>
          options.nodeStatus === "offline" && options.activeConnectionId === null
            ? Effect.succeed({ online: false as const, ack: null })
            : Effect.fail(
                new NodeServiceUnavailableError({ message: options.offlineReplicaMessage }),
              ),
        ),
        Effect.mapError((failure: NodeHubCallError | NodeServiceUnavailableError) => {
          if (failure instanceof NodeServiceUnavailableError) return failure;
          if (failure instanceof NodeOwnershipError) {
            return new ContractNodeNotFoundError({ message: "Compute node not found." });
          }
          if (failure instanceof NodeRpcTimeoutError) {
            return new NodeServiceUnavailableError({
              message: "Paired compute node did not acknowledge the request in time.",
            });
          }
          if (failure instanceof NodeRpcError && failure.code === "payload-too-large") {
            return new NodeBadRequestError({
              message: "Preserved snapshot exceeds the maximum export size limit.",
            });
          }
          return new NodeInternalServerError({ message: options.internalErrorMessage });
        }),
      );
  });

export const handleSendNodeFenceNotice = (input: {
  readonly params: { readonly nodeId: string };
  readonly query: { readonly ownerUserId: string; readonly organizationId?: string | undefined };
  readonly payload: SendNodeFenceNoticeRequest;
}) =>
  Effect.gen(function* () {
    yield* requireServiceKey;
    const node = yield* assertOwnedNode(
      input.params.nodeId,
      input.query.ownerUserId,
      input.query.organizationId,
    );
    const rpcOutcome = yield* callNodePreservationRpc({
      nodeId: node.id,
      nodeStatus: node.status,
      activeConnectionId: node.activeConnectionId,
      ownerUserId: input.query.ownerUserId,
      organizationId: input.query.organizationId,
      timeout: FENCE_NOTICE_RPC_TIMEOUT,
      request: {
        method: "fence-notice",
        params: {
          workspaceId: input.payload.workspaceId,
          ...(input.payload.runId === undefined ? {} : { runId: input.payload.runId }),
          ...(input.payload.worktreeId === undefined
            ? {}
            : { worktreeId: input.payload.worktreeId }),
          ...(input.payload.fencedEpoch === undefined
            ? {}
            : { fencedEpoch: input.payload.fencedEpoch }),
          ...(input.payload.baseCaptureN === undefined
            ? {}
            : { baseCaptureN: input.payload.baseCaptureN }),
          ...(input.payload.baseCommitSha === undefined
            ? {}
            : { baseCommitSha: input.payload.baseCommitSha }),
          ...(input.payload.reason === undefined ? {} : { reason: input.payload.reason }),
        },
      },
      offlineReplicaMessage:
        "Compute node is marked online on another replica and could not be reached for fence notice.",
      internalErrorMessage: "Failed to deliver fence notice to paired compute node.",
    });
    if (!rpcOutcome.online) {
      return {
        nodeId: node.id,
        online: false,
        outcome: "offline" as const,
        hasUnsavedChanges: false,
      };
    }
    const decoded = decodeFenceNoticeAck(rpcOutcome.ack);
    if (Option.isNone(decoded)) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node returned an invalid fence notice acknowledgement.",
      });
    }
    const ack = decoded.value;
    const preservedValid =
      ack.outcome === "preserved"
        ? ack.hasUnsavedChanges && ack.preservationId !== undefined
        : !ack.hasUnsavedChanges;
    if (!preservedValid) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node returned an inconsistent fence notice acknowledgement.",
      });
    }
    return {
      nodeId: node.id,
      online: true,
      outcome: ack.outcome,
      hasUnsavedChanges: ack.hasUnsavedChanges,
      ...(ack.preservationId === undefined ? {} : { preservationId: ack.preservationId }),
      ...(ack.changedFileCount === undefined ? {} : { changedFileCount: ack.changedFileCount }),
      ...(ack.changedFiles === undefined ? {} : { changedFiles: ack.changedFiles }),
      ...(ack.byteSize === undefined ? {} : { byteSize: ack.byteSize }),
      ...(ack.summary === undefined ? {} : { summary: ack.summary }),
      ...(ack.baseCommitSha === undefined ? {} : { baseCommitSha: ack.baseCommitSha }),
    };
  });

export const handleExportNodePreservation = (input: {
  readonly params: { readonly nodeId: string; readonly preservationId: string };
  readonly query: { readonly ownerUserId: string; readonly organizationId?: string | undefined };
  readonly payload: ExportNodePreservationRequest;
}) =>
  Effect.gen(function* () {
    yield* requireServiceKey;
    const effectiveMaxBytes = input.payload.maxBytes ?? MAX_NODE_PRESERVATION_EXPORT_BYTES;
    const node = yield* assertOwnedNode(
      input.params.nodeId,
      input.query.ownerUserId,
      input.query.organizationId,
    );
    const rpcOutcome = yield* callNodePreservationRpc({
      nodeId: node.id,
      nodeStatus: node.status,
      activeConnectionId: node.activeConnectionId,
      ownerUserId: input.query.ownerUserId,
      organizationId: input.query.organizationId,
      timeout: PRESERVATION_EXPORT_RPC_TIMEOUT,
      request: {
        method: "preservation.export",
        params: {
          preservationId: input.params.preservationId,
          maxBytes: effectiveMaxBytes,
        },
      },
      offlineReplicaMessage:
        "Compute node is marked online on another replica and could not be reached to export preservation.",
      internalErrorMessage: "Failed to export fenced preservation from paired compute node.",
    });
    if (!rpcOutcome.online) {
      return {
        nodeId: node.id,
        online: false,
        found: false,
        preservationId: input.params.preservationId,
      };
    }
    const decoded = decodePreservationExportAck(rpcOutcome.ack);
    if (Option.isNone(decoded)) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node returned an invalid preservation export acknowledgement.",
      });
    }
    const ack = decoded.value;
    if (!ack.found) {
      return {
        nodeId: node.id,
        online: true,
        found: false,
        preservationId: input.params.preservationId,
      };
    }
    if (ack.preservationId !== input.params.preservationId || !STRICT_BASE64_RE.test(ack.data)) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node returned a malformed preservation export payload.",
      });
    }
    const rawBytes = Buffer.from(ack.data, "base64").byteLength;
    if (rawBytes !== ack.byteSize || rawBytes > effectiveMaxBytes) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node preservation export payload failed size verification.",
      });
    }
    return {
      nodeId: node.id,
      online: true,
      found: true,
      preservationId: ack.preservationId,
      format: ack.format,
      encoding: ack.encoding,
      data: ack.data,
      byteSize: ack.byteSize,
      changedFiles: ack.changedFiles,
      ...(ack.baseCommitSha === undefined ? {} : { baseCommitSha: ack.baseCommitSha }),
      ...(ack.summary === undefined ? {} : { summary: ack.summary }),
    };
  });

export const handleDiscardNodePreservation = (input: {
  readonly params: { readonly nodeId: string; readonly preservationId: string };
  readonly query: { readonly ownerUserId: string; readonly organizationId?: string | undefined };
}) =>
  Effect.gen(function* () {
    yield* requireServiceKey;
    const node = yield* assertOwnedNode(
      input.params.nodeId,
      input.query.ownerUserId,
      input.query.organizationId,
    );
    const rpcOutcome = yield* callNodePreservationRpc({
      nodeId: node.id,
      nodeStatus: node.status,
      activeConnectionId: node.activeConnectionId,
      ownerUserId: input.query.ownerUserId,
      organizationId: input.query.organizationId,
      timeout: PRESERVATION_DISCARD_RPC_TIMEOUT,
      request: {
        method: "preservation.discard",
        params: {
          preservationId: input.params.preservationId,
        },
      },
      offlineReplicaMessage:
        "Compute node is marked online on another replica and could not be reached to discard preservation.",
      internalErrorMessage: "Failed to discard fenced preservation on paired compute node.",
    });
    if (!rpcOutcome.online) {
      return {
        nodeId: node.id,
        online: false,
        discarded: false,
        preservationId: input.params.preservationId,
      };
    }
    const decoded = decodePreservationDiscardAck(rpcOutcome.ack);
    if (Option.isNone(decoded) || decoded.value.preservationId !== input.params.preservationId) {
      return yield* new NodeInternalServerError({
        message: "Paired compute node returned an invalid preservation discard acknowledgement.",
      });
    }
    return {
      nodeId: node.id,
      online: true,
      discarded: decoded.value.discarded,
      preservationId: decoded.value.preservationId,
    };
  });
