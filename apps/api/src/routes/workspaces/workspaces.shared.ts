/** What every workspace route shares: record types, request headers, names, statuses and the owned-workspace lookups. */
import { randomUUID, timingSafeEqual } from "node:crypto";

import {
  WorkspaceBadRequestError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  type CreateWorkspaceHeaders,
  type WorkspaceEventType,
  type WorkspaceGatewayHeaders,
  type WorkspaceSummary,
} from "@sealant/api-contracts";
import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
} from "@sealant/db";
import { type RuntimeAdapterId, type NewWorkspace } from "@sealant/validators";
import {
  type PersonLayoutContext,
  executorIsRetained as genericExecutorIsRetained,
} from "@sealant/workspaces";
import { type Context, Effect, Schema } from "effect";

import { type ApiSettings } from "../../config/service.js";
import { internalErrors } from "../internal-error.js";

/** The build job could not be queued; `message` is the queue's own. */
class BuildJobPublishError extends Schema.TaggedError<BuildJobPublishError>()(
  "BuildJobPublishError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export const buildJobPublishError = (cause: unknown): BuildJobPublishError =>
  new BuildJobPublishError({
    message: toErrorMessage(cause, "Failed to enqueue workspace build job."),
    cause,
  });

export interface WorkspaceEventDraft {
  readonly workspaceId: string;
  readonly attemptId?: string;
  readonly type: WorkspaceEventType;
  readonly occurredAt: Date;
  readonly message?: string;
  readonly data?: Record<string, unknown>;
}

type WorkspaceRepoService = Context.Service.Shape<typeof WorkspaceRepo>;
type WorkspaceAttemptRepoService = Context.Service.Shape<typeof WorkspaceAttemptRepo>;
type WorkspaceBuildJobRepoService = Context.Service.Shape<typeof WorkspaceBuildJobRepo>;
type WorkspaceRuntimeInstanceRepoService = Context.Service.Shape<
  typeof WorkspaceRuntimeInstanceRepo
>;

export type WorkspaceRecord = NonNullable<
  Effect.Success<ReturnType<WorkspaceRepoService["getWorkspaceById"]>>
>;
export type WorkspaceAttemptRecord = NonNullable<
  Effect.Success<ReturnType<WorkspaceAttemptRepoService["getAttemptById"]>>
>;
export type WorkspaceBuildJobRecord = Effect.Success<
  ReturnType<WorkspaceBuildJobRepoService["getLatestJobByRunId"]>
>;
export type WorkspaceRuntimeInstanceRecord = Effect.Success<
  ReturnType<WorkspaceRuntimeInstanceRepoService["getRuntimeInstanceByRunId"]>
>;
export type WorkspaceAttemptSnapshotRecord = Effect.Success<
  ReturnType<WorkspaceAttemptRepoService["getAttemptSnapshotByRunId"]>
>;
export type WorkspaceRunLinkRecord = Effect.Success<
  ReturnType<WorkspaceRepoService["listWorkspaceAttemptLinks"]>
>[number];

/**
 * A Boat VM recorded removed (`removedAt`: Boat's own word that it no longer has it, written by
 * the stop that found it gone) is never retained, whatever a retention left on record says: its
 * launch error stays history and what became of its work is the capture drain's to report.
 */
export const executorIsRetained: typeof genericExecutorIsRetained = (input) =>
  input.runtimeInstance?.adapter === "boat" && input.runtimeInstance.removedAt !== null
    ? false
    : genericExecutorIsRetained(input);

export const gitHubUnavailableMessage = "GitHub integration is not configured.";

export const toErrorMessage = (error: unknown, fallback: string): string => {
  return error instanceof Error ? error.message : fallback;
};

export const randomId = Effect.sync(() => randomUUID());

export const toIsoString = (value: Date | null | undefined): string | undefined => {
  return value?.toISOString();
};

export const latestDate = (first: Date, ...rest: Array<Date | undefined>): Date => {
  let latest = first;

  for (const candidate of rest) {
    if (candidate !== undefined && candidate.getTime() > latest.getTime()) {
      latest = candidate;
    }
  }

  return latest;
};

/** The runtime an image's per-person capability is answered for, and its ACL support. */
export const personLayoutContext = (
  env: ApiSettings,
  /** The workspace's own runtime when it has one; the deployment's default otherwise. */
  adapter?: RuntimeAdapterId | null,
): PersonLayoutContext => ({
  runtime: adapter ?? env.DEFAULT_RUNTIME_ADAPTER,
  acl: env.SEALANT_WORKSPACE_ACLS,
});

export const readIdempotencyKey = (headers: CreateWorkspaceHeaders): string | undefined => {
  return headers["idempotency-key"];
};

export const readGatewayToken = (headers: WorkspaceGatewayHeaders): string | undefined => {
  return headers["x-sealant-gateway-token"];
};

/** Constant-time shared-token comparison; length mismatch still returns false. */
export const gatewayTokenMatches = (provided: string | undefined, expected: string): boolean => {
  if (provided === undefined) {
    return false;
  }

  const providedBuffer = Buffer.from(provided);
  const expectedBuffer = Buffer.from(expected);

  if (providedBuffer.length !== expectedBuffer.length) {
    return false;
  }

  return timingSafeEqual(providedBuffer, expectedBuffer);
};

export const readPrincipalId = (headers: WorkspaceGatewayHeaders): string | undefined => {
  return headers["x-sealant-principal-id"];
};

export const sanitizeWorkspaceName = (name: string): string => {
  return name.trim().replace(/\s+/g, " ").slice(0, 120);
};

const toTitleToken = (value: string): string => {
  return value
    .trim()
    .split(/[\s._-]+/)
    .filter((segment) => segment.length > 0)
    .map((segment) => {
      return segment.charAt(0).toUpperCase() + segment.slice(1);
    })
    .join(" ");
};

const deriveRepositoryNameToken = (repository: string): string => {
  const segments = repository.split("/").filter((segment) => segment.length > 0);
  const tail = segments[segments.length - 1] ?? repository;
  const token = toTitleToken(tail);

  return token.length > 0 ? token : "Workspace";
};

const deriveSourceRef = (spec: NewWorkspace): string | undefined => {
  const source = spec.sources.workspace;
  if (source.kind !== "git") {
    return undefined;
  }
  const ref = source.ref?.trim() ?? "";
  return ref.length > 0 ? ref : undefined;
};

export const inferWorkspaceName = (input: {
  readonly repository: string;
  readonly tag: string;
  readonly spec: NewWorkspace;
  readonly fallbackId: string;
}): string => {
  const repositoryToken = deriveRepositoryNameToken(input.repository);
  const tagToken = toTitleToken(input.tag);
  const sourceRef = deriveSourceRef(input.spec);
  const refToken = sourceRef === undefined ? "" : toTitleToken(sourceRef);
  const name = sanitizeWorkspaceName(
    [repositoryToken, tagToken, refToken].filter((segment) => segment.length > 0).join(" "),
  );

  if (name.length > 0) {
    return name;
  }

  return `Workspace ${input.fallbackId.slice(0, 8)}`;
};

export const resolveStoredWorkspaceName = (
  workspace: Pick<WorkspaceRecord, "id" | "name">,
): string => {
  const sanitized = sanitizeWorkspaceName(workspace.name);

  if (sanitized.length > 0) {
    return sanitized;
  }

  return `Workspace ${workspace.id.slice(0, 8)}`;
};

export const mapStoredWorkspaceStatus = (
  status: WorkspaceRecord["status"],
): WorkspaceSummary["status"] => {
  switch (status) {
    case "queued":
      return "queued";
    case "running":
      return "running";
    case "ready":
      return "ready";
    case "failed":
      return "failed";
    case "stopped":
      return "stopped";
  }
};

export const parseLimit = (input: {
  readonly raw: string | undefined;
  readonly fallback: number;
  readonly max: number;
  readonly name: string;
}) => {
  if (input.raw === undefined) {
    return Effect.succeed(input.fallback);
  }

  const value = Number.parseInt(input.raw, 10);

  if (!Number.isInteger(value) || value < 1 || value > input.max) {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: `${input.name} must be an integer between 1 and ${input.max}.`,
      }),
    );
  }

  return Effect.succeed(value);
};

export const { withInternalError, failInternal } = internalErrors(
  (message) => new WorkspaceInternalServerError({ message }),
);

/** Load an owner-scoped workspace with the uniform-404 idiom (existence is not leaked). */
// No span of its own: a sub-millisecond lookup whose one query sits directly under the request.
export const requireOwnedWorkspace = Effect.fnUntraced(function* (
  workspaceId: string,
  ownerUserId: string,
) {
  const workspaces = yield* WorkspaceRepo;
  const workspace = yield* withInternalError(
    workspaces.getWorkspaceById(workspaceId),
    "Failed to load workspace.",
  );
  if (workspace === undefined || workspace.ownerUserId !== ownerUserId) {
    return yield* new WorkspaceNotFoundError({
      message: `Workspace not found: ${workspaceId}`,
    });
  }
  return workspace;
});
