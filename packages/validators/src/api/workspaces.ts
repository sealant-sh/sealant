import {
  workspaceRuntimeSchema as contractWorkspaceRuntimeSchema,
  workspaceStatusSchema as contractWorkspaceStatusSchema,
} from "@sealant/api-contracts";
import { Effect, Schema } from "effect";

import { CoercedNumber, IsoDateTime, StrictStruct, TrimmedNonEmpty } from "../schema.js";
import { newWorkspaceSchema } from "../workspaces/payloads.js";
import { runtimeAdapterIdSchema } from "../workspaces/runtime-adapter-ids.js";

export const workspaceAttemptTriggerTypeValues = ["manual", "schedule", "api", "retry"] as const;

/**
 * A workspace's status, as the API's contract answers it: taken from the contract's own list, so a
 * status the API adds (such as `retained`) never fails the web app's validation of a workspace.
 */
export const workspaceStatusSchema = Schema.Literals(contractWorkspaceStatusSchema.literals);

export const workspaceIdParamsSchema = Schema.Struct({
  workspaceId: TrimmedNonEmpty,
});

export const githubWorkspaceSourceSelectionSchema = StrictStruct({
  provider: Schema.Literal("github"),
  installationId: TrimmedNonEmpty,
  installationRepositoryId: TrimmedNonEmpty,
  ref: Schema.optional(TrimmedNonEmpty),
});

export const createWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
  registryId: TrimmedNonEmpty,
  repository: TrimmedNonEmpty,
  tag: TrimmedNonEmpty,
  name: Schema.optional(TrimmedNonEmpty.check(Schema.isMaxLength(120))),
  sourceSelection: Schema.optional(githubWorkspaceSourceSelectionSchema),
  dotfilesSelection: Schema.optional(githubWorkspaceSourceSelectionSchema),
  spec: newWorkspaceSchema,
  // Per-create TTL override in seconds; when omitted the server default
  // (SEALANT_WORKSPACE_DEFAULT_TTL_SECONDS) applies. 0/null is not accepted here — "never
  // expires" is expressed by the server default being unset.
  ttlSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
});

export const renameWorkspaceRequestSchema = Schema.Struct({
  name: TrimmedNonEmpty.check(Schema.isMaxLength(120)),
});

// Lifecycle actions are owner-scoped like execWorkspace: the ownerUserId rides in the payload and
// a mismatch yields a uniform 404 (existence is not leaked).
export const stopWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
});

export const stopWorkspaceResponseSchema = Schema.Struct({
  workspaceId: Schema.String,
  status: workspaceStatusSchema,
});

export const restartWorkspaceRequestSchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
});

export const restartWorkspaceResponseSchema = Schema.Struct({
  workspaceId: Schema.String,
  runId: Schema.String,
  status: workspaceStatusSchema,
});

export const workspaceRuntimeSchema = Schema.Struct({
  adapter: runtimeAdapterIdSchema,
  resourceId: Schema.String,
  reference: Schema.String,
  status: Schema.Literals(contractWorkspaceRuntimeSchema.fields.status.literals),
  endpoint: Schema.optional(Schema.String),
});

export const workspaceSshTargetSchema = Schema.Struct({
  workspaceId: Schema.String,
  attemptId: Schema.String,
  runtime: Schema.Struct({
    adapter: runtimeAdapterIdSchema,
    resourceId: Schema.String,
    reference: Schema.String,
    status: Schema.Literals(contractWorkspaceRuntimeSchema.fields.status.literals),
    endpoint: Schema.String,
  }),
});

export const workspacePublishedImageSchema = Schema.Struct({
  reference: Schema.String,
  digestReference: Schema.String,
  digest: Schema.String,
});

export const workspaceErrorSchema = Schema.Struct({
  message: Schema.String,
  code: Schema.optional(Schema.String),
});

export const createWorkspaceResponseSchema = Schema.Struct({
  workspaceId: Schema.String,
  name: Schema.String,
  status: workspaceStatusSchema,
  registryId: Schema.String,
  repository: Schema.String,
  tag: Schema.String,
});

export const renameWorkspaceResponseSchema = Schema.Struct({
  workspaceId: Schema.String,
  name: Schema.String,
  updatedAt: IsoDateTime,
});

export const workspaceSummarySchema = Schema.Struct({
  workspaceId: Schema.String,
  name: Schema.String,
  ownerUserId: Schema.String,
  status: workspaceStatusSchema,
  registryId: Schema.optional(Schema.String),
  repository: Schema.optional(Schema.String),
  tag: Schema.optional(Schema.String),
  runtime: Schema.optional(workspaceRuntimeSchema),
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  error: Schema.optional(workspaceErrorSchema),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  startedAt: Schema.optional(IsoDateTime),
  finishedAt: Schema.optional(IsoDateTime),
  expiresAt: Schema.optional(IsoDateTime),
});

export const workspaceDetailsSchema = Schema.Struct({
  ...workspaceSummarySchema.fields,
  spec: Schema.optional(newWorkspaceSchema),
});

export const listWorkspacesQuerySchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
  status: Schema.optional(workspaceStatusSchema),
  limit: CoercedNumber.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(100),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(25))),
});

export const listWorkspaceAttemptsQuerySchema = Schema.Struct({
  limit: CoercedNumber.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(100),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(25))),
});

export const listWorkspaceEventsQuerySchema = Schema.Struct({
  limit: CoercedNumber.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(200),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(50))),
});

export const workspaceAttemptRelationSchema = Schema.Literals([
  "launch",
  "rebuild",
  "retry",
  "resume",
]);

export const workspaceAttemptSummarySchema = Schema.Struct({
  attemptId: Schema.String,
  relation: workspaceAttemptRelationSchema,
  status: workspaceStatusSchema,
  triggerType: Schema.Literals(workspaceAttemptTriggerTypeValues),
  triggerRef: Schema.optional(Schema.String),
  runtime: Schema.optional(workspaceRuntimeSchema),
  publishedImage: Schema.optional(workspacePublishedImageSchema),
  error: Schema.optional(workspaceErrorSchema),
  spec: Schema.optional(newWorkspaceSchema),
  queuedAt: IsoDateTime,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  linkedAt: IsoDateTime,
  startedAt: Schema.optional(IsoDateTime),
  finishedAt: Schema.optional(IsoDateTime),
  durationMs: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});

export const listWorkspaceAttemptsResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceAttemptSummarySchema),
});

export const workspaceEventTypeSchema = Schema.Literals([
  "workspace.created",
  "attempt.queued",
  "attempt.running",
  "attempt.succeeded",
  "attempt.failed",
  "attempt.cancelled",
  "image.published",
  "runtime.pending",
  "runtime.running",
  "runtime.ready",
  "runtime.failed",
  "runtime.stopped",
]);

export const workspaceEventSchema = Schema.Struct({
  eventId: Schema.String,
  workspaceId: Schema.String,
  attemptId: Schema.optional(Schema.String),
  type: workspaceEventTypeSchema,
  occurredAt: IsoDateTime,
  message: Schema.optional(Schema.String),
  data: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
});

export const listWorkspaceEventsResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceEventSchema),
});

export const listWorkspacesResponseSchema = Schema.Struct({
  items: Schema.Array(workspaceSummarySchema),
});
