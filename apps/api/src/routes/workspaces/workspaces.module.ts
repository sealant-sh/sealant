import { randomUUID, timingSafeEqual } from "node:crypto";
import { posix } from "node:path";

import {
  type InspectWorkspaceImageRequest,
  type InspectWorkspaceImageResponse,
  PROCESS_USER_UNSUPPORTED_CODE,
  type BindWorkspaceRequest,
  type BrokeredSecret,
  brokeredSecretValuesProblems,
  type FlushWorkspaceCaptureRequest,
  type GetWorkspaceCaptureStatusQuery,
  type ReplanWorkspaceCaptureRequest,
  WorkspaceRuntimeRequirementUnsupportedError,
  WorkspaceBadGatewayError,
  isOciRepository,
  isOciTag,
  OCI_REPOSITORY_MESSAGE,
  WorkspaceBadRequestError,
  WorkspaceDockerServiceUnsupportedError,
  WorkspaceRuntimeEnvReferencesUnsupportedError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceSshOwnerRefusedError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
  WorkspaceUnauthorizedError,
  WorkspaceSshKeyNoLongerRegisteredError,
  type CreateWorkspaceHeaders,
  type CreateWorkspaceRequest,
  type CancelWorkspaceCreateRequest,
  type CreateWorkspaceResponse,
  type GitHubWorkspaceSourceSelection,
  type ListWorkspaceAttemptsQuery,
  type ListWorkspaceAttemptsResponse,
  type ListWorkspaceEventsQuery,
  type ListWorkspaceEventsResponse,
  type ListWorkspacesQuery,
  type ListWorkspacesResponse,
  type RenameWorkspaceRequest,
  type RenameWorkspaceResponse,
  type ClearWorkspaceSshUserQuery,
  type ClearWorkspaceSshUserResponse,
  execRunHarnessId,
  type ExecWorkspaceRequest,
  EXEC_SYNC_OUTPUT_LIMIT_BYTES,
  type ExecWorkspaceSyncResponse,
  type ExpireWorkspaceRequest,
  type ExpireWorkspaceResponse,
  type RecoverWorkspaceRequest,
  type RecoverWorkspaceResponse,
  type RestartWorkspaceRequest,
  type RestartWorkspaceResponse,
  type StopWorkspaceRequest,
  type StopWorkspaceResponse,
  type WorkspaceCreateState,
  type WorkspaceAttemptSummary,
  type WorkspaceCaptureDrain,
  type WorkspaceDetails,
  type WorkspaceEvent,
  type WorkspaceEventType,
  type WorkspaceGatewayHeaders,
  type WorkspaceSshTarget,
  type WorkspaceSummary,
} from "@sealant/api-contracts";
import {
  CAPTURE_OWNER_MAP_ENV,
  encodeCaptureOwnerMap,
} from "@sealant/api-contracts/capture-owner-map";
import {
  CAPTURE_TOKEN_SECRET_ENV_NAME,
  formatWorkspaceEnvIssue,
  parseWorkspaceSecretEnv,
} from "@sealant/api-contracts/workspace-environment";
import {
  claudeApiKeyUnsupported,
  connectedAccountProviders,
  createConnectedAccountRef,
  CredentialCipher,
  endpointKeyUnsupported,
  parseStoredCredential,
} from "@sealant/credentials";
import {
  ResourceDomainRepo,
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  ProfileRepo,
  RunRepo,
  SshKeyRepo,
  WorkspaceAttemptRepo,
  WorkspaceControlScopeTakenError,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceCreateReservationRepo,
  WorkspaceEgressRepo,
  DatabaseTransaction,
  executorOriginFromStored,
  UserRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type ConnectedAccount,
  type WorkspaceCaptureDrain as WorkspaceCaptureDrainRecord,
  ConnectedAccountBindingRepo,
  WorkspaceBuildJobStateRepo,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureRecoveryRepo,
} from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import {
  GitHubSourceIntegrationService,
  createGitHubInstallationRepositoryAuthRef,
} from "@sealant/source-integrations";
import { executeExecRun } from "@sealant/telemetry";
import {
  boatSupport,
  nativeImageScopeSchema,
  BOAT_RUNTIME_ID,
  type RuntimeAdapterId,
  type RuntimeRequest,
  runtimeRefusal,
  runtimeSupport,
  newWorkspaceSchema,
  workspaceBindSchema,
  workspaceDotfilesArchiveSchema,
  type NewWorkspace,
} from "@sealant/validators";
import { schemaIssues } from "@sealant/validators/schema";
import {
  bakedImagesFromEnv,
  personLayoutCapability,
  processUserCapability,
  type ProcessUserChannel,
  planWorkspaceImageBuild,
  planMicrovmWorkspaceImage,
  microvmImagePlanConfigFromEnv,
  loadMicrovmContextFiles,
  processImagePlatform,
  type PersonLayoutContext,
  homePathProblem,
  attestationCoversObservations,
  captureFlushAnswer,
  captureStatusAnswer,
  CaptureObservationUnrecordedError,
  OBSERVATION_FENCE_MARGIN_MS,
  type CaptureObservationRecorder,
  observedCaptureFromStored,
  storedCaptureStatus,
  bindRootMountPath,
  runtimeRestartsRetainedExecutors,
  sealBrokeredValues,
  UnknownWorkspacePackageError,
  unknownWorkspacePackageIds,
  UnsupportedWorkspacePackageError,
  unsupportedWorkspacePackages,
  type CaptureFlushRequest,
  type DaemonAddress,
  DaemonConnections,
  type DaemonRpc,
  type SealantError,
  resolveWorkspaceError,
  resolveWorkspacePublishedImage,
  resolveWorkspacePublication,
  BoatImageInspection,
  recordedControlScope,
  resolveWorkspaceRuntime,
  resolveWorkspacePhase,
  resolveWorkspaceStatus,
  executorIsRetained as genericExecutorIsRetained,
  linkToLaunch,
  runExecDispatchOf,
  withPinnedEgressPolicy,
  type WorkspaceSshGatewayConfig,
} from "@sealant/workspaces";
import {
  Cause,
  Clock,
  type Context,
  Duration,
  Effect,
  Option,
  Result,
  Schema,
  type Types,
} from "effect";

import { revealed } from "../../config/secrets.js";
import { ApiEnv, type ApiSettings } from "../../config/service.js";
import { resolveWorkspaceSshGatewayConfig } from "../../lib/workspace-ssh-gateway.js";
import { requireBoatAccount, requireBoatConfigured } from "../../services/boat-availability.js";
import {
  WorkspaceBuildJobPublisherService,
  WorkspaceLifecyclePublisherService,
} from "../../services/control-plane-capabilities/service.js";
import { wakeDispatchedRun } from "../../services/control-plane-capabilities/wake.js";
import { requireLiveWorkspaceRoom, spendOwnerLaunch } from "../../services/owner-budgets.js";
import { OWNER_REQUIRED_HINT, ownerScopeOf, scopeAdmits } from "../../services/owner-scope.js";
import { runtimeInstall } from "../../services/runtime-support.js";
import { internalErrors } from "../internal-error.js";
import {
  checkProcessUser,
  processUserNameRefusal,
  processUserOnLegacyRoute,
} from "../process-user.js";
import { mapRun } from "../runs/runs.module.js";
import { resolveDaemonAddress, resolveDaemonInstance } from "../sessions/sessions.module.js";
import { validateClientSuppliedAuthRefs } from "./client-authrefs.js";
import { resolveSelectedConnectedAccount } from "./connected-account-selection.js";
import {
  captureDestinationRefusal,
  gitHubWebHostOf,
  parseAllowedCaptureOrigins,
} from "./credential-destinations.js";
import { currentWorkspaceRuntime, currentWorkspaceRuntimes } from "./current-runtime.js";

/** The build job could not be queued; `message` is the queue's own. */
class BuildJobPublishError extends Schema.TaggedError<BuildJobPublishError>()(
  "BuildJobPublishError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

const buildJobPublishError = (cause: unknown): BuildJobPublishError =>
  new BuildJobPublishError({
    message: toErrorMessage(cause, "Failed to enqueue workspace build job."),
    cause,
  });

interface WorkspaceEventDraft {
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

type WorkspaceRecord = NonNullable<
  Effect.Success<ReturnType<WorkspaceRepoService["getWorkspaceById"]>>
>;
type WorkspaceAttemptRecord = NonNullable<
  Effect.Success<ReturnType<WorkspaceAttemptRepoService["getAttemptById"]>>
>;
type WorkspaceBuildJobRecord = Effect.Success<
  ReturnType<WorkspaceBuildJobRepoService["getLatestJobByRunId"]>
>;
type WorkspaceRuntimeInstanceRecord = Effect.Success<
  ReturnType<WorkspaceRuntimeInstanceRepoService["getRuntimeInstanceByRunId"]>
>;
type WorkspaceAttemptSnapshotRecord = Effect.Success<
  ReturnType<WorkspaceAttemptRepoService["getAttemptSnapshotByRunId"]>
>;
type WorkspaceRunLinkRecord = Effect.Success<
  ReturnType<WorkspaceRepoService["listWorkspaceAttemptLinks"]>
>[number];

/**
 * A Boat VM recorded removed (`removedAt`: Boat's own word that it no longer has it, written by
 * the stop that found it gone) is never retained, whatever a retention left on record says: its
 * launch error stays history and what became of its work is the capture drain's to report.
 */
const executorIsRetained: typeof genericExecutorIsRetained = (input) =>
  input.runtimeInstance?.adapter === "boat" && input.runtimeInstance.removedAt !== null
    ? false
    : genericExecutorIsRetained(input);

const gitHubUnavailableMessage = "GitHub integration is not configured.";

const toErrorMessage = (error: unknown, fallback: string): string => {
  return error instanceof Error ? error.message : fallback;
};

const randomId = Effect.sync(() => randomUUID());

const toIsoString = (value: Date | null | undefined): string | undefined => {
  return value?.toISOString();
};

const latestDate = (first: Date, ...rest: Array<Date | undefined>): Date => {
  let latest = first;

  for (const candidate of rest) {
    if (candidate !== undefined && candidate.getTime() > latest.getTime()) {
      latest = candidate;
    }
  }

  return latest;
};

const isObjectWithCause = (value: unknown): value is { readonly cause: unknown } => {
  return typeof value === "object" && value !== null && "cause" in value;
};

const errorIncludes = (error: unknown, token: string): boolean => {
  if (error instanceof Error && error.message.includes(token)) {
    return true;
  }

  if (isObjectWithCause(error)) {
    return errorIncludes(error.cause, token);
  }

  return false;
};

/**
 * Every error the chain holds: each `cause`, and each failure and defect of an Effect `Cause` on
 * the way (a Drizzle query error carries the driver's error inside one).
 */
const errorChain = (error: unknown, depth = 0): readonly unknown[] => {
  if (depth > 12 || typeof error !== "object" || error === null) {
    return [error];
  }
  const nested: unknown[] = [];
  if (Cause.isCause(error)) {
    for (const reason of error.reasons) {
      if (Cause.isFailReason(reason)) nested.push(reason.error);
      if (Cause.isDieReason(reason)) nested.push(reason.defect);
    }
  } else if (isObjectWithCause(error)) {
    nested.push(error.cause);
  }
  return [error, ...nested.flatMap((next) => errorChain(next, depth + 1))];
};

/** Whether a Postgres error with this SQLSTATE is anywhere in the cause chain. */
const errorHasSqlState = (error: unknown, code: string): boolean =>
  errorChain(error).some(
    (entry) =>
      typeof entry === "object" && entry !== null && "code" in entry && entry.code === code,
  );

const isForeignKeyConstraintError = (error: unknown): boolean => {
  return (
    errorHasSqlState(error, "23503") ||
    errorIncludes(error, "FOREIGN KEY constraint failed") ||
    errorIncludes(error, "violates foreign key constraint")
  );
};

/** A unique index refused the write: Postgres `23505`, or SQLite's wording. */
export const isUniqueConstraintError = (error: unknown): boolean => {
  return (
    errorHasSqlState(error, "23505") ||
    errorIncludes(error, "UNIQUE constraint failed") ||
    errorIncludes(error, "duplicate key value violates unique constraint")
  );
};

/** The runtime an image's per-person capability is answered for, and its ACL support. */
const personLayoutContext = (
  env: ApiSettings,
  /** The workspace's own runtime when it has one; the deployment's default otherwise. */
  adapter?: RuntimeAdapterId | null,
): PersonLayoutContext => ({
  runtime: adapter ?? env.DEFAULT_RUNTIME_ADAPTER,
  acl: env.SEALANT_WORKSPACE_ACLS,
});

/** The spec, parsed and checked against this API's default runtime. */
export const parseWorkspaceSpec = (spec: unknown) =>
  Effect.flatMap(ApiEnv, (env) => parseWorkspaceSpecFor(env, spec));

const parseWorkspaceSpecFor = (env: ApiSettings, spec: unknown) => {
  const parsed = Schema.decodeUnknownResult(newWorkspaceSchema)(spec);

  if (Result.isFailure(parsed)) {
    const firstIssue = schemaIssues(parsed.failure)[0]?.message;
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: firstIssue ?? "Workspace spec is invalid.",
      }),
    );
  }

  // A launch's logins go into its credentialsHome (§6d): the same rules as any home, on a runtime
  // that can write them there (not Cloudflare, whose bridge writes at $HOME only).
  const credentialsHome = parsed.success.runtime.credentialsHome;
  const family =
    parsed.success.target.runtime.family === "auto"
      ? env.DEFAULT_RUNTIME_ADAPTER
      : parsed.success.target.runtime.family;
  if (credentialsHome !== undefined && family === "cloudflare") {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message:
          "credentialsHome is not available on the Cloudflare runtime: its bridge writes logins at $HOME only.",
      }),
    );
  }
  // An owner map makes the executor a per-person one; only the capture source states it, and only
  // where an image can report that its daemon applies it: not Cloudflare's sandboxes.
  const source = parsed.success.sources.workspace;
  if (source.kind === "capture" && source.ownerMap !== undefined && family === "cloudflare") {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message:
          "source.ownerMap is not available on the Cloudflare runtime: its sandboxes record no per-person capability.",
      }),
    );
  }
  if (Object.hasOwn(parsed.success.runtime.env, CAPTURE_OWNER_MAP_ENV)) {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: `runtime.env may not name ${CAPTURE_OWNER_MAP_ENV}: the owner map is source.ownerMap on a capture source.`,
      }),
    );
  }
  const homeProblem =
    credentialsHome === undefined ? undefined : homePathProblem(credentialsHome.path);
  if (credentialsHome !== undefined && homeProblem !== undefined) {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: `credentialsHome '${credentialsHome.path}': ${homeProblem}`,
      }),
    );
  }

  return Effect.succeed(parsed.success);
};

/**
 * The spec as the attempt snapshot records it. The snapshot backs sync-backs and the workspace
 * detail view; the dotfiles archive payloads (multi-MB base64 of the caller's shell configs)
 * belong only in the build job payload the worker consumes, not in the durable, API-visible
 * snapshot.
 */
const snapshotSpecOf = (spec: NewWorkspace): NewWorkspace =>
  spec.runtime.dotfilesArchives.length === 0
    ? spec
    : { ...spec, runtime: { ...spec.runtime, dotfilesArchives: [] } };

const recordedDotfilesArchivesSchema = Schema.Struct({
  runtime: Schema.Struct({
    dotfilesArchives: Schema.Array(workspaceDotfilesArchiveSchema).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

/**
 * The dotfiles archives a previous launch carried, read from its build job payload: the one
 * place they are kept (see `snapshotSpecOf`). Only this field is read, so an unrelated change to
 * the spec schema since that launch cannot cost a relaunch its dotfiles.
 */
const recordedDotfilesArchives = (workspaceId: string, jobPayload: unknown) => {
  const parsed = Schema.decodeUnknownResult(recordedDotfilesArchivesSchema)(jobPayload);
  if (Result.isFailure(parsed)) {
    return Effect.fail(
      new WorkspaceConflictError({
        message: `Workspace ${workspaceId} cannot be restarted: the dotfiles archives its last launch recorded do not parse (${schemaIssues(parsed.failure)[0]?.message ?? "invalid"}).`,
      }),
    );
  }
  return Effect.succeed(parsed.success.runtime.dotfilesArchives);
};

/**
 * A capture source's session channel must be a destination this install hands a session token
 * to: an approved origin when the operator pinned any, and a transport the daemon will dial.
 */
const validateCaptureDestination = (spec: NewWorkspace) =>
  Effect.gen(function* () {
    const env = yield* ApiEnv;
    const source = spec.sources.workspace;
    if (source.kind !== "capture") return;
    const allowedOrigins = parseAllowedCaptureOrigins(env.SEALANT_CAPTURE_ALLOWED_ENDPOINTS);
    if (allowedOrigins === null) {
      return yield* new WorkspaceInternalServerError({
        message:
          "SEALANT_CAPTURE_ALLOWED_ENDPOINTS must be comma-separated http(s) origins with no path.",
      });
    }
    if (source.transport !== undefined && env.DEFAULT_RUNTIME_ADAPTER === "cloudflare") {
      // The adapter refuses it at launch, after the token is sealed and an image is built.
      return yield* new WorkspaceBadRequestError({
        message:
          "The cloudflare runtime dials the capture channel over https with the public roots; source.transport is not supported.",
      });
    }
    const refusal = captureDestinationRefusal({
      endpoint: source.endpoint,
      plaintext: source.transport?.plaintext === true,
      allowedOrigins,
      refusePlaintext: env.SEALANT_CAPTURE_REFUSE_PLAINTEXT,
    });
    if (refusal !== null) {
      return yield* new WorkspaceForbiddenError({ message: refusal });
    }
  });

/**
 * The capture source's session credential (sealantd ADR-0015) is the one secret the create request
 * carries outside `secretEnv`: required exactly when the workspace source is `capture`, and sealed
 * into the same channel under its platform-owned name. Pairing is enforced here so a token can
 * never be sealed for a source that would not consume it, and a capture source never launches
 * without one (the daemon would fail boot with no channel credential, late and unreadable).
 */
const resolveCaptureSecretEnv = (input: {
  readonly spec: NewWorkspace;
  readonly captureToken: string | undefined;
}) =>
  Effect.gen(function* () {
    const isCapture = input.spec.sources.workspace.kind === "capture";
    if (isCapture && input.captureToken === undefined) {
      return yield* new WorkspaceBadRequestError({
        message:
          "A capture-sourced workspace needs `captureToken`: the session credential the daemon registers with.",
      });
    }
    if (!isCapture && input.captureToken !== undefined) {
      return yield* new WorkspaceBadRequestError({
        message: "`captureToken` applies only to a capture workspace source.",
      });
    }
    return input.captureToken === undefined
      ? {}
      : { [CAPTURE_TOKEN_SECRET_ENV_NAME]: input.captureToken };
  });

/**
 * Validate and seal the create-request `secretEnv` (the transient secret channel) together with
 * the platform-owned entries the control plane adds beside it. Rejections carry the policy's
 * value-free wording; nothing to seal yields undefined. Sealing uses the same credential cipher
 * as connected accounts, so the row is unreadable without the install's key.
 */
const sealSecretEnv = (
  secretEnv: Readonly<Record<string, string>> | undefined,
  platformSecretEnv: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    let callerEnv: Readonly<Record<string, string>> = {};
    if (secretEnv !== undefined && Object.keys(secretEnv).length > 0) {
      const parsed = parseWorkspaceSecretEnv(secretEnv);
      if (!parsed.ok) {
        return yield* new WorkspaceBadRequestError({
          message: `secretEnv was rejected: ${parsed.issues.map(formatWorkspaceEnvIssue).join("; ")}`,
        });
      }
      callerEnv = parsed.env;
    }
    const merged = { ...callerEnv, ...platformSecretEnv };
    if (Object.keys(merged).length === 0) {
      return undefined;
    }
    const cipher = yield* CredentialCipher;
    const sealed = yield* cipher.encrypt(JSON.stringify(merged)).pipe(
      Effect.mapError((error) =>
        // An install without the key holds a cipher that refuses to seal: say so now, rather
        // than let the worker fail the launch later with no way to open the row.
        error.operation === "configure"
          ? new WorkspaceServiceUnavailableError({
              message:
                "secretEnv and capture sources require SEALANT_CREDENTIALS_KEY to be configured.",
            })
          : new WorkspaceInternalServerError({
              message: `Could not seal secretEnv for launch: ${error.message}`,
            }),
      ),
    );
    return sealed.sealed;
  });

/**
 * Check the values a request sends for its brokered secrets and seal them for storage: one value
 * per `secretRef`, none unused (the shared `brokeredSecretValuesProblems`), sealed with the
 * credential key, which must be configured when there is anything to seal. No secrets yields
 * undefined. Refusals never echo a value.
 */
export const sealBrokeredSecretValues = Effect.fn("sealant.workspace.seal_secrets")(function* (
  brokeredSecrets: readonly BrokeredSecret[],
  values: Readonly<Record<string, string>>,
) {
  const env = yield* ApiEnv;
  const problems = brokeredSecretValuesProblems(brokeredSecrets, values);
  if (problems.length > 0) {
    return yield* new WorkspaceBadRequestError({ message: problems.join("; ") });
  }
  if (brokeredSecrets.length === 0) return undefined;
  if ((revealed(env.SEALANT_CREDENTIALS_KEY)?.trim() ?? "") === "") {
    return yield* new WorkspaceServiceUnavailableError({
      message: "Brokered secrets require SEALANT_CREDENTIALS_KEY to be configured.",
    });
  }
  const cipher = yield* CredentialCipher;
  return yield* sealBrokeredValues(cipher, values).pipe(
    Effect.mapError(
      (error) =>
        new WorkspaceInternalServerError({
          message: `Could not seal the brokered secret values: ${error.message}`,
        }),
    ),
  );
});

/**
 * A brokered secret's variable that `secretEnv` sets too would be ambiguous in the workspace,
 * whichever value won. The SDK refuses it with the same words.
 */
const brokeredSecretEnvCollision = (
  brokeredSecrets: readonly BrokeredSecret[],
  secretEnv: Readonly<Record<string, string>> | undefined,
) => {
  const problems = brokeredSecrets.flatMap((secret) =>
    secretEnv !== undefined && Object.hasOwn(secretEnv, secret.name)
      ? [`brokeredSecrets \`${secret.secretId}\`: ${secret.name} is also set in secretEnv`]
      : [],
  );
  return problems.length === 0
    ? Effect.void
    : Effect.fail(new WorkspaceBadRequestError({ message: problems.join("; ") }));
};

const readIdempotencyKey = (headers: CreateWorkspaceHeaders): string | undefined => {
  return headers["idempotency-key"];
};

const readGatewayToken = (headers: WorkspaceGatewayHeaders): string | undefined => {
  return headers["x-sealant-gateway-token"];
};

/** Constant-time shared-token comparison; length mismatch still returns false. */
const gatewayTokenMatches = (provided: string | undefined, expected: string): boolean => {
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

const readPrincipalId = (headers: WorkspaceGatewayHeaders): string | undefined => {
  return headers["x-sealant-principal-id"];
};

const sanitizeWorkspaceName = (name: string): string => {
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

const inferWorkspaceName = (input: {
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

const resolveStoredWorkspaceName = (workspace: Pick<WorkspaceRecord, "id" | "name">): string => {
  const sanitized = sanitizeWorkspaceName(workspace.name);

  if (sanitized.length > 0) {
    return sanitized;
  }

  return `Workspace ${workspace.id.slice(0, 8)}`;
};

const mapStoredWorkspaceStatus = (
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

const parseLimit = (input: {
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

const parseRequestedPackageIds = (spec: NewWorkspace): string[] => {
  return spec.tooling.packages.map((pkg) => pkg.id);
};

const parseRequestedOsFamily = (
  spec: NewWorkspace,
): "auto" | "arch" | "fedora" | "nix" | "ubuntu" | "custom" => {
  return spec.target.os.family;
};

/**
 * A managed family needs a named target for its packages. The ids themselves are checked against
 * the catalog when the request arrives and stay catalog ids in the spec: the image planner maps
 * each one to its family's own names. Rewriting them here to one family's names (`python3`, `gh`)
 * handed the planner names the catalog does not know, and every nix, Fedora and Ubuntu image that
 * asked for `python` or `github-cli` failed to build (alpha, 2026-09-25).
 */
const packageTargetRefusal = (spec: NewWorkspace): string | undefined =>
  parseRequestedPackageIds(spec).length > 0 && parseRequestedOsFamily(spec) === "auto"
    ? "Package validation requires an explicit target OS. Set spec.target.os.family to arch, fedora, nix, or ubuntu for this request."
    : undefined;

/** A copy of the spec this request may rewrite before it is stored. */
type EditableSpec = Types.Mutable<NewWorkspace>;

const cloneSpecForSourceSelection = (spec: NewWorkspace): EditableSpec => {
  return structuredClone(spec);
};

const buildGitHubWorkspaceSource = (input: {
  /** `GITHUB_API_BASE_URL`: the web host the minted URL names. */
  readonly gitHubApiBaseUrl: string;
  readonly installationRepositoryId: string;
  readonly fullName: string;
  readonly ref: string;
}): NewWorkspace["sources"]["workspace"] => {
  return {
    kind: "git",
    provider: "github",
    // The same host `validateClientSuppliedAuthRefs` binds the ref to, so a rerun that resubmits
    // this minted spec passes on GitHub Enterprise Server as it does on github.com.
    url: `https://${gitHubWebHostOf(input.gitHubApiBaseUrl)}/${input.fullName}.git`,
    ref: input.ref,
    authRef: createGitHubInstallationRepositoryAuthRef(input.installationRepositoryId),
  };
};

const buildGitHubDotfilesInput = (input: {
  /** `GITHUB_API_BASE_URL`: the web host the minted URL names. */
  readonly gitHubApiBaseUrl: string;
  readonly installationRepositoryId: string;
  readonly fullName: string;
  readonly ref: string;
}): NewWorkspace["sources"]["inputs"][number] => {
  return {
    id: `dotfiles-${input.installationRepositoryId}`,
    kind: "git",
    purpose: "dotfiles",
    provider: "github",
    // The same host `validateClientSuppliedAuthRefs` binds the ref to, so a rerun that resubmits
    // this minted spec passes on GitHub Enterprise Server as it does on github.com.
    url: `https://${gitHubWebHostOf(input.gitHubApiBaseUrl)}/${input.fullName}.git`,
    ref: input.ref,
    authRef: createGitHubInstallationRepositoryAuthRef(input.installationRepositoryId),
  };
};

const upsertDotfilesSourceInput = (
  spec: NewWorkspace,
  dotfilesInput: ReturnType<typeof buildGitHubDotfilesInput>,
) => {
  const nextSpec: EditableSpec = structuredClone(spec);
  const nextInputs = nextSpec.sources.inputs
    .filter((input) => {
      return input.purpose !== "dotfiles";
    })
    .concat(dotfilesInput);

  nextSpec.sources = {
    ...nextSpec.sources,
    inputs: nextInputs,
  };

  return parseWorkspaceSpec(nextSpec);
};

export const { withInternalError, failInternal } = internalErrors(
  (message) => new WorkspaceInternalServerError({ message }),
);

// Mirrors the daemon's `is_proper_descendant`: component-boundary prefix, equality rejected —
// mounting an entire store root as a workspace is always a configuration error. Both sides are
// schema-guaranteed absolute + normalized (no "..", no "//", no trailing slash).
const isProperDescendant = (path: string, root: string): boolean =>
  path !== root && path.startsWith(`${root}/`);

// Container paths an extra mount must never shadow: the working directory (the reviewable work
// product lands there; docker would also create root-owned dirs inside the caller-owned primary
// mount) and the daemon's control-socket dir. Overlap in either direction is rejected.
const pathsOverlap = (a: string, b: string): boolean =>
  a === b || isProperDescendant(a, b) || isProperDescendant(b, a);

const SEALANTD_CONTROL_DIR = "/run/sealant";

/**
 * Mount policy gate — the primary mount source and the additional `sources.mounts` alike. Mounts
 * bind a caller-named HOST path into the container, which is an escalation surface — so every host
 * path must be a proper descendant of an operator-configured allowlist root
 * (`SEALANT_MOUNT_ALLOWED_STORE_ROOTS`, the same knob the in-container daemon re-enforces at boot
 * for the primary mount). No allowlist configured = every mount is rejected. Mirrors the
 * credentialRefs rule: the caller's spec is never trusted on its own. Extra mounts additionally
 * carry a caller-named CONTAINER path, checked here against the resolved working directory.
 * A capture harness home is executor-local rather than mounted, but it is checked here against the
 * working directory, daemon control directory, and extra mount targets. Only the parsed spec knows
 * the runtime defaults needed for those checks.
 */
const validateWorkspaceMounts = (input: {
  readonly spec: NewWorkspace;
  readonly sourceSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    const source = input.spec.sources.workspace;
    const extraMounts = input.spec.sources.mounts;
    if (source.kind !== "git" && input.sourceSelection !== undefined) {
      return yield* new WorkspaceBadRequestError({
        message:
          "A mount-, standby- or capture-sourced workspace cannot also carry a GitHub source selection.",
      });
    }
    const workingDirectory = input.spec.runtime.workingDirectory;
    const normalizedWorkingDirectory = posix.normalize(workingDirectory).replace(/\/+$/, "") || "/";
    if (source.kind === "capture" && source.harnessHome !== undefined) {
      const harnessHome = source.harnessHome;
      if (pathsOverlap(harnessHome, normalizedWorkingDirectory)) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps the working directory (${workingDirectory}): ${harnessHome}`,
        });
      }
      if (pathsOverlap(harnessHome, SEALANTD_CONTROL_DIR)) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps the daemon control dir (${SEALANTD_CONTROL_DIR}): ${harnessHome}`,
        });
      }
      const overlappingMountTarget = extraMounts
        .flatMap((mount) =>
          mount.bindable
            ? [mount.mountPath, bindRootMountPath(mount.mountPath)]
            : [mount.mountPath],
        )
        .find((mountPath) => pathsOverlap(harnessHome, mountPath));
      if (overlappingMountTarget !== undefined) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps an extra mount target (${overlappingMountTarget}): ${harnessHome}`,
        });
      }
    }
    // A standby root (sealantd ADR-0014) is a caller-owned host directory like any mount: the same
    // allowlist applies, and the daemon re-checks it at boot. Git and capture sources name no host
    // path at all, so with no extra mounts there is nothing for the allowlist to gate.
    const hostPaths = [
      ...(source.kind === "mount" ? [source.hostPath] : []),
      ...(source.kind === "standby" ? [source.rootPath] : []),
      ...extraMounts.map((mount) => mount.hostPath),
    ];
    if (hostPaths.length === 0) {
      return;
    }
    const allowedRoots = (env.SEALANT_MOUNT_ALLOWED_STORE_ROOTS ?? "")
      .split(":")
      .map((root) => root.trim())
      .filter((root) => root.length > 0);
    if (allowedRoots.length === 0) {
      return yield* new WorkspaceForbiddenError({
        message:
          "Workspace mounts are not enabled on this install (set SEALANT_MOUNT_ALLOWED_STORE_ROOTS).",
      });
    }
    const invalidRoot = allowedRoots.find(
      (root) => !root.startsWith("/") || root.split("/").some((s) => s === "." || s === ".."),
    );
    if (invalidRoot !== undefined) {
      return yield* new WorkspaceInternalServerError({
        message: `SEALANT_MOUNT_ALLOWED_STORE_ROOTS contains an invalid root: ${invalidRoot}`,
      });
    }
    for (const hostPath of hostPaths) {
      if (!allowedRoots.some((root) => isProperDescendant(hostPath, root.replace(/\/+$/, "")))) {
        return yield* new WorkspaceForbiddenError({
          message: `Mount path is not a proper descendant of an allowed store root: ${hostPath}`,
        });
      }
    }
    const seenMountPaths = new Set<string>();
    for (const mount of extraMounts) {
      if (pathsOverlap(mount.mountPath, normalizedWorkingDirectory)) {
        return yield* new WorkspaceBadRequestError({
          message: `Extra mount path overlaps the working directory (${workingDirectory}): ${mount.mountPath}`,
        });
      }
      if (pathsOverlap(mount.mountPath, SEALANTD_CONTROL_DIR)) {
        return yield* new WorkspaceBadRequestError({
          message: `Extra mount path overlaps the daemon control dir (${SEALANTD_CONTROL_DIR}): ${mount.mountPath}`,
        });
      }
      if (seenMountPaths.has(mount.mountPath)) {
        return yield* new WorkspaceBadRequestError({
          message: `Duplicate extra mount path: ${mount.mountPath}`,
        });
      }
      seenMountPaths.add(mount.mountPath);
    }
  });
};

const resolveGitHubSourceSelection = (input: {
  readonly ownerUserId: string;
  readonly spec: NewWorkspace;
  readonly sourceSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    if (input.sourceSelection === undefined) {
      return {
        spec: input.spec,
      };
    }

    const gitHubSourceIntegration = yield* GitHubSourceIntegrationService;
    if (!gitHubSourceIntegration.isConfigured()) {
      return yield* new WorkspaceServiceUnavailableError({ message: gitHubUnavailableMessage });
    }

    const gitHubInstallationRepository = yield* GitHubInstallationRepo;
    const gitHubInstallationRepositoryCacheRepository =
      yield* GitHubInstallationRepositoryCacheRepo;

    const installationRepositoryRecord = yield* withInternalError(
      gitHubInstallationRepositoryCacheRepository.getInstallationRepositoryById(
        input.sourceSelection.installationRepositoryId,
      ),
      "Failed to load GitHub installation repository.",
    );

    if (installationRepositoryRecord === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository not found: ${input.sourceSelection.installationRepositoryId}`,
      });
    }

    if (installationRepositoryRecord.removedAt !== null) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository ${input.sourceSelection.installationRepositoryId} is no longer available.`,
      });
    }

    if (installationRepositoryRecord.installationId !== input.sourceSelection.installationId) {
      return yield* new WorkspaceBadRequestError({
        message: "GitHub source selection did not match the selected installation.",
      });
    }

    const installation = yield* withInternalError(
      gitHubInstallationRepository.getInstallationById(input.sourceSelection.installationId),
      "Failed to load GitHub installation.",
    );

    if (installation === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation not found: ${input.sourceSelection.installationId}`,
      });
    }

    if (installation.status !== "active") {
      return yield* new WorkspaceForbiddenError({
        message: `GitHub installation ${installation.id} is not active.`,
      });
    }

    const hasGrant = yield* withInternalError(
      gitHubInstallationRepository.userHasInstallationGrant({
        installationId: installation.id,
        userId: input.ownerUserId,
      }),
      "Failed to verify GitHub installation access.",
    );

    if (!hasGrant) {
      return yield* new WorkspaceForbiddenError({
        message: `User ${input.ownerUserId} does not have access to GitHub installation ${installation.id}.`,
      });
    }

    const effectiveSpec = cloneSpecForSourceSelection(input.spec);
    const workspaceSource = buildGitHubWorkspaceSource({
      gitHubApiBaseUrl: env.GITHUB_API_BASE_URL,
      installationRepositoryId: installationRepositoryRecord.id,
      fullName: installationRepositoryRecord.fullName,
      ref: input.sourceSelection.ref ?? installationRepositoryRecord.defaultBranch,
    });

    effectiveSpec.sources = {
      ...effectiveSpec.sources,
      workspace: workspaceSource,
    };

    const parsedSpec = yield* parseWorkspaceSpec(effectiveSpec);

    return {
      repositoryId: installationRepositoryRecord.repositoryId,
      spec: parsedSpec,
    };
  });
};

const resolveGitHubDotfilesSelection = (input: {
  readonly ownerUserId: string;
  readonly spec: NewWorkspace;
  readonly dotfilesSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    if (input.dotfilesSelection === undefined) {
      return {
        spec: input.spec,
      };
    }

    const gitHubSourceIntegration = yield* GitHubSourceIntegrationService;
    if (!gitHubSourceIntegration.isConfigured()) {
      return yield* new WorkspaceServiceUnavailableError({ message: gitHubUnavailableMessage });
    }

    const gitHubInstallationRepository = yield* GitHubInstallationRepo;
    const gitHubInstallationRepositoryCacheRepository =
      yield* GitHubInstallationRepositoryCacheRepo;

    const installationRepositoryRecord = yield* withInternalError(
      gitHubInstallationRepositoryCacheRepository.getInstallationRepositoryById(
        input.dotfilesSelection.installationRepositoryId,
      ),
      "Failed to load GitHub installation repository.",
    );

    if (installationRepositoryRecord === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository not found: ${input.dotfilesSelection.installationRepositoryId}`,
      });
    }

    if (installationRepositoryRecord.removedAt !== null) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository ${input.dotfilesSelection.installationRepositoryId} is no longer available.`,
      });
    }

    if (installationRepositoryRecord.installationId !== input.dotfilesSelection.installationId) {
      return yield* new WorkspaceBadRequestError({
        message: "Dotfiles GitHub selection did not match the selected installation.",
      });
    }

    const installation = yield* withInternalError(
      gitHubInstallationRepository.getInstallationById(input.dotfilesSelection.installationId),
      "Failed to load GitHub installation.",
    );

    if (installation === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation not found: ${input.dotfilesSelection.installationId}`,
      });
    }

    if (installation.status !== "active") {
      return yield* new WorkspaceForbiddenError({
        message: `GitHub installation ${installation.id} is not active.`,
      });
    }

    const hasGrant = yield* withInternalError(
      gitHubInstallationRepository.userHasInstallationGrant({
        installationId: installation.id,
        userId: input.ownerUserId,
      }),
      "Failed to verify GitHub installation access.",
    );

    if (!hasGrant) {
      return yield* new WorkspaceForbiddenError({
        message: `User ${input.ownerUserId} does not have access to GitHub installation ${installation.id}.`,
      });
    }

    const dotfilesInput = buildGitHubDotfilesInput({
      gitHubApiBaseUrl: env.GITHUB_API_BASE_URL,
      installationRepositoryId: installationRepositoryRecord.id,
      fullName: installationRepositoryRecord.fullName,
      ref: input.dotfilesSelection.ref ?? installationRepositoryRecord.defaultBranch,
    });

    const parsedSpec = yield* upsertDotfilesSourceInput(input.spec, dotfilesInput);

    return {
      spec: parsedSpec,
    };
  });
};

type WorkspaceCredentialRef = NewWorkspace["runtime"]["credentialRefs"][number];

/**
 * Whether a Claude account holds an API key, read from its payload. One that cannot be read is
 * left to the launch, which refuses it with its own words.
 */
/**
 * Why a launch cannot carry this account's login: a Claude API key, or a key whose requests go to
 * an endpoint, which a launch would write without it. `undefined` when it can.
 */
const launchRefusal = (account: ConnectedAccount) =>
  Effect.gen(function* () {
    if (account.provider === "github" || account.provider === "antigravity") return undefined;
    const cipher = yield* CredentialCipher;
    return yield* cipher.decrypt(account.encryptedPayload).pipe(
      Effect.flatMap((plaintext) =>
        Effect.try(() => {
          const [, payload] = parseStoredCredential(account.provider, plaintext);
          if (!("apiKey" in payload)) return undefined;
          if (account.provider === "claude") return claudeApiKeyUnsupported(account.name);
          return payload.baseUrl === undefined ? undefined : endpointKeyUnsupported(account.name);
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
  });

/**
 * Resolve the connected-account selection into opaque blueprint `credentialRefs`
 * (`connected-account:<id>`). Explicit per-provider entries win over the profile's bindings.
 * Values starting with "cacc_" are account ids; anything else is a per-provider account name.
 * Nothing is placed here — the worker decrypts just before launch; a Claude or Codex account is
 * read only to refuse early a key a launch cannot carry.
 */
export const resolveWorkspaceCredentialRefs = Effect.fn(
  "sealant.workspace.resolve_credential_refs",
)(function* (input: {
  readonly ownerUserId: string;
  readonly credentials: CreateWorkspaceRequest["credentials"];
}) {
  const credentials = input.credentials;
  const refs: WorkspaceCredentialRef[] = [];

  if (credentials === undefined) {
    return refs;
  }

  const connectedAccountRepo = yield* ConnectedAccountBindingRepo;
  const profileBound = new Map<ConnectedAccount["provider"], ConnectedAccount>();

  if (credentials.profileId !== undefined) {
    const profileRepo = yield* ProfileRepo;

    const profile = yield* withInternalError(
      profileRepo.getProfileById(credentials.profileId),
      "Failed to load profile.",
    );

    // Uniform 404: unknown profile and someone else's profile look identical.
    if (profile === undefined || profile.ownerUserId !== input.ownerUserId) {
      return yield* new WorkspaceNotFoundError({
        message: `Profile not found: ${credentials.profileId}`,
      });
    }

    const bindings = yield* withInternalError(
      connectedAccountRepo.getBindingsForProfileWithAccounts(profile.id),
      "Failed to load profile credential bindings.",
    );

    for (const { binding, account } of bindings) {
      profileBound.set(binding.provider, account);
    }
  }

  for (const provider of connectedAccountProviders) {
    const explicit = credentials[provider];
    let account: ConnectedAccount | undefined;

    if (explicit === undefined) {
      const bound = profileBound.get(provider);

      // A binding pointing at an unusable account (archived, invalidated by a 401, or a key a
      // launch cannot carry) is effectively disconnected — skip it rather than fail every launch
      // that uses this profile (surfaces show it as "needs reconnect"). Only an explicitly-named
      // account hard-fails.
      if (
        bound === undefined ||
        bound.archivedAt !== null ||
        bound.status !== "active" ||
        (yield* launchRefusal(bound)) !== undefined
      ) {
        continue;
      }

      account = bound;
    } else {
      // Explicit selection: uniform 404 for an account the caller cannot name, 409 for a
      // broken one (shared with the credential switch).
      account = yield* resolveSelectedConnectedAccount({
        ownerUserId: input.ownerUserId,
        provider,
        selection: explicit,
      });
    }

    const refusal = explicit === undefined ? undefined : yield* launchRefusal(account);
    if (refusal !== undefined) {
      return yield* new WorkspaceConflictError({
        message: refusal,
        code: "connected-account-unsupported",
        provider,
      });
    }

    refs.push({ provider, ref: createConnectedAccountRef(account.id) });
  }

  return refs;
});

const mapWorkspaceAttemptSummary = (
  env: ApiSettings,
  link: WorkspaceRunLinkRecord,
  attempt: WorkspaceAttemptRecord,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  retained: boolean,
): WorkspaceAttemptSummary => {
  const runtime = resolveWorkspaceRuntime(runtimeInstance, {
    workspaceId: link.workspaceId,
    ...(sshGatewayConfig === undefined ? {} : { sshGateway: sshGatewayConfig }),
    retained,
  });
  const publication = resolveWorkspacePublication(latestJob);
  const publishedImage = resolveWorkspacePublishedImage(
    latestJob,
    personLayoutContext(env, runtimeInstance?.adapter),
  );
  const error = resolveWorkspaceError(latestJob, runtimeInstance);
  const startedAt = attempt.startedAt ?? latestJob?.startedAt;
  const finishedAt = attempt.finishedAt ?? latestJob?.finishedAt;

  return {
    attemptId: attempt.id,
    relation: link.relation,
    status: resolveWorkspaceStatus({
      attempt,
      ...(latestJob === undefined ? {} : { latestJob }),
      ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
      retained,
    }),
    triggerType: attempt.triggerType,
    ...(attempt.triggerRef === null ? {} : { triggerRef: attempt.triggerRef }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(publishedImage === undefined ? {} : { publishedImage }),
    ...(publication === undefined ? {} : { publication }),
    ...(error === undefined ? {} : { error }),
    ...(latestJob === undefined ? {} : { spec: latestJob.requestPayload }),
    queuedAt: attempt.queuedAt.toISOString(),
    createdAt: attempt.createdAt.toISOString(),
    updatedAt: attempt.updatedAt.toISOString(),
    linkedAt: link.linkedAt.toISOString(),
    ...(toIsoString(startedAt) === undefined ? {} : { startedAt: toIsoString(startedAt) }),
    ...(toIsoString(finishedAt) === undefined ? {} : { finishedAt: toIsoString(finishedAt) }),
    ...(attempt.durationMs === null ? {} : { durationMs: attempt.durationMs }),
  };
};

const toEventId = (input: {
  readonly workspaceId: string;
  readonly attemptId?: string;
  readonly type: WorkspaceEventType;
  readonly occurredAt: Date;
}): string => {
  return [
    input.workspaceId,
    input.attemptId ?? "workspace",
    input.type,
    input.occurredAt.getTime(),
  ].join(":");
};

const toEventResponse = (input: WorkspaceEventDraft): WorkspaceEvent => {
  return {
    eventId: toEventId(input),
    workspaceId: input.workspaceId,
    ...(input.attemptId === undefined ? {} : { attemptId: input.attemptId }),
    type: input.type,
    occurredAt: input.occurredAt.toISOString(),
    ...(input.message === undefined ? {} : { message: input.message }),
    ...(input.data === undefined ? {} : { data: input.data }),
  };
};

const mapWorkspaceSummary = (
  env: ApiSettings,
  workspace: WorkspaceRecord,
  attempt: WorkspaceAttemptRecord | undefined,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  /** `executorIsRetained` for the latest run: status and runtime read `retained`. */
  retained: boolean,
): WorkspaceSummary => {
  const resolvedRuntime = resolveWorkspaceRuntime(runtimeInstance, {
    workspaceId: workspace.id,
    ...(sshGatewayConfig === undefined ? {} : { sshGateway: sshGatewayConfig }),
    retained,
  });
  // The executor carries the launch identity and control scope its create named (recorded on
  // its attempt); the scope the runtime recorded is the one it mounted.
  const sameRun = attempt !== undefined && attempt.id === runtimeInstance?.runId;
  const launchId = sameRun ? attempt.launchId : null;
  const controlScope = resolvedRuntime?.controlScope ?? (sameRun ? attempt.controlScope : null);
  const runtime =
    resolvedRuntime === undefined
      ? resolvedRuntime
      : {
          ...resolvedRuntime,
          ...(launchId === null ? {} : { launchId }),
          ...(controlScope === null || controlScope === undefined ? {} : { controlScope }),
        };
  const publication = resolveWorkspacePublication(latestJob);
  const publishedImage = resolveWorkspacePublishedImage(
    latestJob,
    personLayoutContext(env, runtimeInstance?.adapter),
  );
  // From the sealantd of the image the latest launch built; the exec or session asks the daemon.
  const processUser =
    latestJob === undefined
      ? undefined
      : processUserCapability(
          latestJob.resultPayload?.metadata?.imageProbe,
          runtimeInstance?.adapter ?? env.DEFAULT_RUNTIME_ADAPTER,
        );
  const error = resolveWorkspaceError(latestJob, runtimeInstance);
  const updatedAt = latestDate(
    workspace.updatedAt,
    attempt?.updatedAt,
    latestJob?.updatedAt,
    runtimeInstance?.updatedAt,
  );
  const startedAt = attempt?.startedAt ?? latestJob?.startedAt;
  const finishedAt = attempt?.finishedAt ?? latestJob?.finishedAt;
  const status =
    attempt === undefined
      ? mapStoredWorkspaceStatus(workspace.status)
      : resolveWorkspaceStatus({
          attempt,
          ...(latestJob === undefined ? {} : { latestJob }),
          ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
          retained,
        });
  const phase = resolveWorkspacePhase({
    status,
    ...(latestJob === undefined ? {} : { latestJob }),
    ...(runtimeInstance === undefined ? {} : { runtimeInstance }),
  });

  return {
    workspaceId: workspace.id,
    name: resolveStoredWorkspaceName(workspace),
    ownerUserId: workspace.ownerUserId,
    status,
    ...(latestJob === undefined
      ? {}
      : {
          registryId: latestJob.registryId,
          repository: latestJob.repository,
          tag: latestJob.tag,
        }),
    ...(runtime === undefined ? {} : { runtime }),
    ...(publishedImage === undefined ? {} : { publishedImage }),
    ...(publication === undefined ? {} : { publication }),
    ...(processUser === undefined ? {} : { processUser }),
    ...(error === undefined ? {} : { error }),
    ...(phase === undefined ? {} : { phase }),
    createdAt: workspace.createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    ...(toIsoString(startedAt) === undefined ? {} : { startedAt: toIsoString(startedAt) }),
    ...(toIsoString(finishedAt) === undefined ? {} : { finishedAt: toIsoString(finishedAt) }),
    ...(workspace.expiresAt === null ? {} : { expiresAt: workspace.expiresAt.toISOString() }),
  };
};

const mapWorkspaceDetails = (
  env: ApiSettings,
  workspace: WorkspaceRecord,
  attempt: WorkspaceAttemptRecord | undefined,
  latestJob: WorkspaceBuildJobRecord,
  runtimeInstance: WorkspaceRuntimeInstanceRecord,
  attemptSnapshot: WorkspaceAttemptSnapshotRecord,
  sshGatewayConfig: WorkspaceSshGatewayConfig | undefined,
  retained: boolean,
): WorkspaceDetails => {
  const summary = mapWorkspaceSummary(
    env,
    workspace,
    attempt,
    latestJob,
    runtimeInstance,
    sshGatewayConfig,
    retained,
  );
  const userSpec = attemptSnapshot?.userSpecPayload ?? latestJob?.requestPayload;

  return {
    ...summary,
    ...(userSpec === undefined ? {} : { spec: userSpec }),
  };
};

const acceptedWorkspaceResponse = (
  workspaceId: string,
  name: string,
  input: {
    readonly registryId: string;
    readonly repository: string;
    readonly tag: string;
  },
): CreateWorkspaceResponse => {
  return {
    workspaceId,
    name,
    status: "queued",
    registryId: input.registryId,
    repository: input.repository,
    tag: input.tag,
  };
};

/**
 * The answer to a create that repeats an earlier one's idempotency key: that workspace, as it is
 * now — its status, its latest run, and its executor once one exists — marked `replayed`.
 */
const replayedWorkspaceResponse = (workspace: WorkspaceRecord) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    const runId = workspace.latestRunId ?? undefined;
    const attempt =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceAttemptRepo).getAttemptById(runId),
            "Failed to load the workspace attempt.",
          );
    const latestJob =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceBuildJobRepo).getLatestJobByRunId(runId),
            "Failed to load the workspace build job.",
          );
    const runtimeInstance =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceRuntimeInstanceRepo)
              .getRuntimeInstanceByRunId(runId)
              .pipe(Effect.flatMap(currentWorkspaceRuntime)),
            "Failed to load the workspace runtime.",
          );
    const drain =
      runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceCaptureDrainRepo).getByRunId(runId),
            "Failed to load the workspace capture drain.",
          );
    const summary = mapWorkspaceSummary(
      env,
      workspace,
      attempt,
      latestJob,
      runtimeInstance,
      resolveWorkspaceSshGatewayConfig(env),
      executorIsRetained({
        runtimeInstance,
        retainedAt: drain?.retainedAt,
        captureDrainState: drain?.state,
      }),
    );
    const response: CreateWorkspaceResponse = {
      workspaceId: workspace.id,
      name: summary.name,
      status: summary.status,
      registryId: latestJob?.registryId ?? env.REGISTRY_NAME,
      repository: latestJob?.repository ?? summary.repository ?? workspace.id,
      tag: latestJob?.tag ?? summary.tag ?? "latest",
      ...(runId === undefined ? {} : { runId }),
      ...(summary.runtime === undefined ? {} : { runtime: summary.runtime }),
      replayed: true,
      ...(attempt?.controlScope === null || attempt?.controlScope === undefined
        ? {}
        : { controlScope: attempt.controlScope }),
    };
    return response;
  });
};

/**
 * Whether a workspace an idempotent create made finished its create: it names a latest run and
 * that run has its launch job. A create commits the workspace, its attempt, the link, the
 * snapshot and the job in one transaction, so only a workspace from before that (a create that
 * died between its separate writes) can be half-made.
 */
const workspaceCreateFinished = (workspace: WorkspaceRecord) =>
  Effect.gen(function* () {
    const runId = workspace.latestRunId;
    if (runId === null) {
      return false;
    }
    const job = yield* withInternalError(
      (yield* WorkspaceBuildJobRepo).getLatestJobByRunId(runId),
      "Failed to load the workspace build job.",
    );
    return job !== undefined;
  });

/**
 * The owner's workspace an earlier create with this idempotency key made, as a replayed answer —
 * or, when that create never finished (a half-made workspace from before creates were atomic),
 * the workspace to finish (`resume`). Keys are scoped to the owner: another owner's workspace is
 * never returned. A workspace made before keys were stored on it is found through its launch
 * job, and only when the owner matches.
 */
const findIdempotentWorkspace = (idempotencyKey: string, ownerUserId: string) => {
  return Effect.gen(function* () {
    const byKey = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByIdempotencyKey({ ownerUserId, idempotencyKey }),
      "Failed to load the workspace by idempotency key.",
    );
    if (byKey !== undefined) {
      if (!(yield* workspaceCreateFinished(byKey))) {
        return { resume: byKey } as const;
      }
      return { replay: yield* replayedWorkspaceResponse(byKey) } as const;
    }

    const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
    const workspaceAttempts = yield* WorkspaceAttemptRepo;
    const existingJob = yield* withInternalError(
      workspaceBuildJobs.getJobByIdempotencyKey(idempotencyKey),
      "Failed to load existing workspace build job by idempotency key.",
    );
    if (existingJob === undefined || existingJob.runId === null) {
      return undefined;
    }
    const existingRun = yield* withInternalError(
      workspaceAttempts.getAttemptById(existingJob.runId),
      "Failed to load existing workspace attempt.",
    );
    if (existingRun === undefined || existingRun.ownerUserId !== ownerUserId) {
      return undefined;
    }
    const existingWorkspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByAttemptId(existingRun.id),
      "Failed to load existing workspace.",
    );
    if (existingWorkspace === undefined)
      return yield* new WorkspaceConflictError({
        message: "The committed create no longer has a workspace.",
      });
    return { replay: yield* replayedWorkspaceResponse(existingWorkspace) } as const;
  });
};

/** The replayed answer of a committed create, or `undefined` when there is none (yet). */
const maybeReturnExistingIdempotentWorkspace = (idempotencyKey: string, ownerUserId: string) =>
  findIdempotentWorkspace(idempotencyKey, ownerUserId).pipe(
    Effect.map((found) => (found !== undefined && "replay" in found ? found.replay : undefined)),
  );

/** The refusal of a create whose key the owner cancelled. */
const createCancelledError = (idempotencyKey: string) =>
  new WorkspaceConflictError({
    message: `The create with idempotency key ${idempotencyKey} was cancelled; no create with that key launches. Create with a new key.`,
    code: "create-cancelled",
  });

/** A create's key stopped being pending before its transaction committed. */
class CreateReservationLost extends Schema.TaggedError<CreateReservationLost>()(
  "CreateReservationLost",
  { message: Schema.String },
) {}

/**
 * Whether `runtime` puts its workspaces behind their own egress proxy: Docker and host-vm, the
 * runtimes whose `brokeredSecrets` row in the runtime table is supported (only a proxy brokers a
 * secret). A host revocation is enforced only by a proxy, so a runtime without one cannot honor
 * it: the table has no row of its own for revoked hosts, hence this list.
 */
export const runsEgressProxy = (runtime: string): boolean =>
  runtime === "docker" || runtime === "host-vm";

/**
 * Why a host revocation cannot be enforced on `runtime` for a workspace with `spec`, or undefined
 * when it can: a runtime that runs no proxy, or a Docker workspace with Docker inside, whose Docker
 * service reaches the network on its own, past the proxy (the reason restricted egress refuses it
 * too). Reporting such a revocation `enforced` would mislead.
 */
export const hostRevocationRefusal = (
  runtime: string,
  spec:
    | {
        readonly tooling?:
          | {
              readonly services?:
                | { readonly docker?: { readonly enabled?: boolean } | undefined }
                | undefined;
            }
          | undefined;
      }
    | undefined,
): string | undefined => {
  if (!runsEgressProxy(runtime)) {
    return `The ${runtime} runtime runs no egress proxy, so it cannot refuse a host: revoke brokered secrets by id instead, or move the workspace to Docker or Host VM (host-vm).`;
  }
  if (runtime === "docker" && spec?.tooling?.services?.docker?.enabled === true) {
    return "This Docker workspace runs Docker inside, whose service reaches the network on its own, past the egress proxy, so a host revocation cannot be enforced. Turn Docker off for this workspace, or switch the runtime to Host VM (host-vm).";
  }
  return undefined;
};

/**
 * A create's (and a restart's) runtime refusals, from the table `GET /v1/workspaces/runtimes`
 * answers with: what the request asks of its runtime that the runtime does not support is refused
 * here, before anything is reserved, with the sentence the report gives for it. The adapters keep
 * their own refusal as a second check.
 */
const refuseUnsupportedRuntimeRequest = (runtime: RuntimeAdapterId, request: RuntimeRequest) =>
  Effect.gen(function* () {
    const refusal = runtimeRefusal(runtimeSupport(runtime, yield* runtimeInstall), request);
    if (refusal === undefined) return;
    switch (refusal.code) {
      case "workspace-docker-unsupported":
        return yield* new WorkspaceDockerServiceUnsupportedError({
          message: refusal.message,
          code: refusal.code,
        });
      case "runtime-env-references-unsupported":
        return yield* new WorkspaceRuntimeEnvReferencesUnsupportedError({
          message: refusal.message,
          code: refusal.code,
        });
      case "runtime-os-unsupported":
      case "runtime-requirement-unsupported":
        return yield* new WorkspaceRuntimeRequirementUnsupportedError({
          message: refusal.message,
          code: refusal.code,
        });
    }
  });

const authorizeImageScope = (input: {
  readonly ownerUserId: string;
  readonly imageScopeId?: string | undefined;
}) =>
  Effect.gen(function* () {
    const parsed = Schema.decodeUnknownResult(nativeImageScopeSchema)(
      input.imageScopeId === undefined
        ? { kind: "owner", ownerUserId: input.ownerUserId }
        : { kind: "resource-domain", domainId: input.imageScopeId },
    );
    if (Result.isFailure(parsed))
      return yield* new WorkspaceNotFoundError({ message: "Image scope not found." });
    const scope = parsed.success;
    if (scope.kind === "resource-domain") {
      const authorized = yield* withInternalError(
        Effect.gen(function* () {
          const domains = yield* Effect.serviceOption(ResourceDomainRepo);
          return (
            Option.isSome(domains) &&
            (yield* domains.value.canUseImages(scope.domainId, input.ownerUserId))
          );
        }),
        "Failed to authorize image scope.",
      );
      if (!authorized)
        return yield* new WorkspaceNotFoundError({ message: "Image scope not found." });
    }
    return scope;
  });

export const createWorkspace = Effect.fn("sealant.workspace.create")(function* (input: {
  readonly payload: CreateWorkspaceRequest;
  readonly headers: CreateWorkspaceHeaders;
}) {
  const env = yield* ApiEnv;
  const body = input.payload;
  const idempotencyKey = body.idempotencyKey ?? readIdempotencyKey(input.headers);

  // An idempotent create: a committed one replays; a cancelled key refuses; a create from
  // before creates were atomic that left its workspace half-made is finished (`resuming`). The
  // key is reserved (`pending`) before anything is written, and committed with everything the
  // create writes, in one transaction.
  let resuming: WorkspaceRecord | undefined;
  const reservations = yield* WorkspaceCreateReservationRepo;
  if (idempotencyKey !== undefined) {
    const found = yield* findIdempotentWorkspace(idempotencyKey, body.ownerUserId);
    if (found !== undefined && "replay" in found) {
      return found.replay;
    }
    resuming = found?.resume;
  }

  if (body.registryId !== env.REGISTRY_NAME) {
    return yield* new WorkspaceNotFoundError({
      message: `Unknown registry: ${body.registryId}`,
    });
  }
  // The image name becomes registry URL segments and `docker` arguments in the worker. Refuse
  // one outside the OCI grammar here, as a 400, not an hour later as a failed build.
  if (!isOciRepository(body.repository.trim()) || !isOciTag(body.tag.trim())) {
    return yield* new WorkspaceBadRequestError({
      message: `repository ${OCI_REPOSITORY_MESSAGE}; tag must match [A-Za-z0-9_][A-Za-z0-9._-]{0,127}.`,
    });
  }

  const parsedSpec = yield* parseWorkspaceSpec(body.spec);
  const imageScope = yield* authorizeImageScope(body);
  const runtimeFamily =
    parsedSpec.target.runtime.family === "auto"
      ? env.DEFAULT_RUNTIME_ADAPTER
      : parsedSpec.target.runtime.family;
  // A source selection becomes a git source once it is resolved below.
  yield* refuseUnsupportedRuntimeRequest(
    runtimeFamily,
    body.sourceSelection === undefined
      ? parsedSpec
      : { ...parsedSpec, sources: { ...parsedSpec.sources, workspace: { kind: "git" } } },
  );
  if (runtimeFamily === BOAT_RUNTIME_ID) yield* requireBoatConfigured;
  yield* requireBoatAccount(parsedSpec, runtimeFamily);
  // The brokered secrets' values reach only the egress proxy: checked and sealed before
  // anything is reserved, stored with the workspace below.
  const brokeredSecrets = parsedSpec.brokeredSecrets ?? [];
  yield* brokeredSecretEnvCollision(brokeredSecrets, body.secretEnv);
  const brokeredValuesSealed = yield* sealBrokeredSecretValues(
    brokeredSecrets,
    body.brokeredSecretValues ?? {},
  );
  if (idempotencyKey !== undefined) {
    const reservation = yield* withInternalError(
      reservations.reserve({
        ownerUserId: body.ownerUserId,
        idempotencyKey,
        ...(body.launchId === undefined ? {} : { launchId: body.launchId }),
      }),
      "Failed to reserve the create's idempotency key.",
    );
    if (reservation.state === "cancelled") {
      return yield* createCancelledError(idempotencyKey);
    }
    if (reservation.state === "created") {
      // Committed by a create that raced this one past the lookup above.
      const committed = yield* maybeReturnExistingIdempotentWorkspace(
        idempotencyKey,
        body.ownerUserId,
      );
      if (committed !== undefined) {
        return committed;
      }
      return yield* new WorkspaceConflictError({
        message: `The create with idempotency key ${idempotencyKey} finished, and its workspace no longer exists.`,
      });
    }
  }

  // The owner's own Linux user, never one the caller names (Mend ADR 0016, decision 10): the
  // uid of the home sealant writes and holds the owner's logins in.
  const sshUser =
    body.sshAsOwner === true ? yield* ownerSshUser(parsedSpec, body.ownerUserId) : undefined;

  // A managed family installs the catalog's packages only. Refuse an unknown id here, as a 400
  // naming it, rather than minutes later as a failed build. A custom base image takes any
  // name its own package manager knows.
  const unknownPackages =
    parsedSpec.target.os.family === "custom"
      ? []
      : unknownWorkspacePackageIds(parseRequestedPackageIds(parsedSpec));
  if (unknownPackages.length > 0) {
    return yield* new WorkspaceBadRequestError({
      message: new UnknownWorkspacePackageError(unknownPackages).message,
    });
  }
  // A package the family installs but cannot run (Fedora's ffmpeg without libx264), refused the
  // same way, with the catalog's reason.
  const osFamily = parsedSpec.target.os.family;
  if (osFamily !== "custom" && osFamily !== "auto") {
    const unsupportedPackages = unsupportedWorkspacePackages(
      osFamily,
      parseRequestedPackageIds(parsedSpec),
    );
    if (unsupportedPackages.length > 0) {
      return yield* new WorkspaceBadRequestError({
        message: new UnsupportedWorkspacePackageError(osFamily, unsupportedPackages).message,
      });
    }
  }

  // Validate BEFORE the selection resolvers so what we check is exactly what the caller sent;
  // the refs the resolvers mint afterwards are server-owned.
  yield* validateClientSuppliedAuthRefs({
    ownerUserId: body.ownerUserId,
    spec: parsedSpec,
  });

  yield* validateWorkspaceMounts({
    spec: parsedSpec,
    sourceSelection: body.sourceSelection,
  });

  // The capture token goes to the endpoint the caller names (CORE-05): check the destination
  // before the token is sealed for a launch.
  yield* validateCaptureDestination(parsedSpec);

  const sourceSelectionResult = yield* resolveGitHubSourceSelection({
    ownerUserId: body.ownerUserId,
    spec: parsedSpec,
    sourceSelection: body.sourceSelection,
  });

  const dotfilesSelectionResult = yield* resolveGitHubDotfilesSelection({
    ownerUserId: body.ownerUserId,
    spec: sourceSelectionResult.spec,
    dotfilesSelection: body.dotfilesSelection,
  });

  const workspaceId = resuming?.id ?? (yield* randomId);
  const runId = yield* randomId;
  const jobId = yield* randomId;

  const packageRefusal = packageTargetRefusal(dotfilesSelectionResult.spec);
  if (packageRefusal !== undefined) {
    return yield* new WorkspaceBadRequestError({ message: packageRefusal });
  }

  // Budgets last among the refusals (CORE-04): a request that was never going to launch spends
  // nothing, and nothing has been created yet, so a refusal leaves no effect behind. Two creates
  // that race past the ceiling together both pass it: the ceiling can be overshot by the
  // number in flight, never by more.
  yield* requireLiveWorkspaceRoom(body.ownerUserId);
  yield* spendOwnerLaunch(body.ownerUserId);

  const resolvedSpec: EditableSpec = dotfilesSelectionResult.spec;

  // Connected-account selection -> opaque blueprint credentialRefs. The contract-level
  // `credentials` field wins over one embedded in the spec (newWorkspaceSchema allows both).
  // Always replace any client-supplied `runtime.credentialRefs`: the only refs that may reach
  // the worker are ones we just resolved through ownership/status checks. A caller could
  // otherwise embed `runtime.credentialRefs` pointing at another user's account id and have the
  // worker decrypt and inject it (the refs are opaque `connected-account:<id>` pointers).
  const credentialRefs = yield* resolveWorkspaceCredentialRefs({
    ownerUserId: body.ownerUserId,
    credentials: body.credentials ?? resolvedSpec.credentials,
  });

  resolvedSpec.runtime = { ...resolvedSpec.runtime, credentialRefs };

  // The transient secret channel. Validated with the public policy (same messages the SDK
  // showed client-side), then SEALED for the job row only: never the spec, never the attempt
  // snapshot, never a read response. The worker decrypts just before launch and the row is
  // cleared once the launch phase settles.
  const captureSecretEnv = yield* resolveCaptureSecretEnv({
    spec: resolvedSpec,
    captureToken: body.captureToken,
  });
  const secretEnvSealed = yield* sealSecretEnv(body.secretEnv, captureSecretEnv);
  // The create-payload `credentials` key is now fully lowered into `runtime.credentialRefs` —
  // strip it before the spec is persisted for the build job: the worker's blueprint schema is
  // strict, and a spec that keeps the key fails every build at `parseWorkspaceBlueprint`
  // ("Unrecognized key: credentials" — hit by every mount+credentials create on 0.7.0).
  delete resolvedSpec.credentials;

  const workspaceName =
    resuming !== undefined
      ? resolveStoredWorkspaceName(resuming)
      : body.name === undefined
        ? inferWorkspaceName({
            repository: body.repository,
            tag: body.tag,
            spec: resolvedSpec,
            fallbackId: workspaceId,
          })
        : sanitizeWorkspaceName(body.name);

  const workspaces = yield* WorkspaceRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const jobStates = yield* WorkspaceBuildJobStateRepo;
  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const egress = yield* WorkspaceEgressRepo;
  const transaction = yield* DatabaseTransaction;

  // Everything a create writes commits together, with its key's reservation: a create that
  // dies part-way leaves nothing behind (its key stays `pending`, and a repeat of the create
  // finishes it), never a workspace with no launch to replay forever.
  const persistenceResult = yield* Effect.result(
    Effect.gen(function* () {
      // TTL: per-create override wins; otherwise the install-wide default (if configured).
      const ttlSeconds = body.ttlSeconds ?? env.SEALANT_WORKSPACE_DEFAULT_TTL_SECONDS;
      const createdAt = yield* Clock.currentTimeMillis;

      const workspace =
        resuming ??
        (yield* workspaces.createWorkspace({
          id: workspaceId,
          name: workspaceName,
          ownerUserId: body.ownerUserId,
          ...(body.sourceSelection === undefined
            ? {}
            : { repositoryId: sourceSelectionResult.repositoryId }),
          requestedByUserId: body.ownerUserId,
          status: "queued",
          ...(ttlSeconds === undefined
            ? {}
            : { expiresAt: new Date(createdAt + ttlSeconds * 1000) }),
          // The workspace row is written first: a racing create with the same key fails here,
          // on the owner-scoped unique index, before anything else of it exists.
          ...(idempotencyKey === undefined ? {} : { idempotencyKey }),
          ...(sshUser === undefined ? {} : { sshUser }),
        }));

      // The pinned policy commits with the workspace, before its launch is published: the
      // launch reads it. A resumed create writes it again (the same values, replaced).
      if (resolvedSpec.networkPolicy !== undefined || brokeredSecrets.length > 0) {
        yield* egress.putPolicy({
          workspaceId: workspace.id,
          networkPolicy: resolvedSpec.networkPolicy,
          brokeredSecrets,
          brokeredValuesSealed: brokeredValuesSealed?.sealed,
          encryptionKeyId: brokeredValuesSealed?.keyId,
        });
      }

      const attempt = yield* workspaceAttempts.createQueuedAttempt({
        id: runId,
        ownerUserId: body.ownerUserId,
        ...(body.sourceSelection === undefined
          ? {}
          : { repositoryId: sourceSelectionResult.repositoryId }),
        triggerType: "api",
        requestedByUserId: body.ownerUserId,
        ...(body.launchId === undefined ? {} : { launchId: body.launchId }),
        ...(body.controlScope === undefined ? {} : { controlScope: body.controlScope }),
      });

      yield* workspaces.linkWorkspaceAttempt({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        relation: "launch",
      });

      yield* workspaceAttempts.setAttemptSnapshot({
        runId: attempt.id,
        specPayload: snapshotSpecOf(resolvedSpec),
      });

      yield* workspaceBuildJobs.insertQueuedJob({
        id: jobId,
        runId: attempt.id,
        registryId: body.registryId,
        repository: body.repository,
        tag: body.tag,
        requestPayload: resolvedSpec,
        imageScope,
        ...(secretEnvSealed === undefined ? {} : { secretEnvSealed }),
      });

      // The commit point of an idempotent create: only while its key is still pending (not
      // cancelled, not committed by another create). Otherwise nothing above commits.
      if (idempotencyKey !== undefined) {
        const committed = yield* reservations.markCreated({
          ownerUserId: body.ownerUserId,
          idempotencyKey,
          workspaceId: workspace.id,
        });
        if (!committed) {
          return yield* Effect.fail(
            new CreateReservationLost({
              message: `The create's idempotency key ${idempotencyKey} is no longer pending.`,
            }),
          );
        }
      }
      if (resuming !== undefined) {
        // A half-made workspace is finished: it is queued again, like a new one.
        yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "queued" });
      }
    }).pipe(transaction.run),
  );

  if (Result.isFailure(persistenceResult)) {
    const persistenceError = persistenceResult.failure;

    if (idempotencyKey !== undefined && persistenceError instanceof CreateReservationLost) {
      // Cancelled, or committed by another create, while this one was writing.
      const standing = yield* withInternalError(
        reservations.get({ ownerUserId: body.ownerUserId, idempotencyKey }),
        "Failed to read the create's idempotency key.",
      );
      if (standing?.state === "cancelled") {
        return yield* createCancelledError(idempotencyKey);
      }
      const committed = yield* maybeReturnExistingIdempotentWorkspace(
        idempotencyKey,
        body.ownerUserId,
      );
      if (committed !== undefined) {
        return committed;
      }
    }

    if (isForeignKeyConstraintError(persistenceError)) {
      return yield* new WorkspaceNotFoundError({
        message: `Unknown owner user: ${body.ownerUserId}`,
      });
    }

    if (persistenceError instanceof WorkspaceControlScopeTakenError) {
      return yield* new WorkspaceConflictError({
        code: "control-scope-taken",
        message: `The control scope ${persistenceError.controlScope} is another executor's; name a scope no executor has held.`,
      });
    }

    if (idempotencyKey !== undefined && isUniqueConstraintError(persistenceError)) {
      const existing = yield* maybeReturnExistingIdempotentWorkspace(
        idempotencyKey,
        body.ownerUserId,
      );

      if (existing !== undefined) {
        return existing;
      }
    }

    return yield* failInternal("Failed to create workspace.", persistenceError);
  }

  const workspaceBuildJobPublisher = yield* WorkspaceBuildJobPublisherService;
  const requestTrace = yield* currentTraceCarrier;

  yield* workspaceBuildJobPublisher
    .publishRequested({ jobId, trace: requestTrace })
    .pipe(Effect.mapError((cause) => buildJobPublishError(cause)))
    .pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          // The job, its attempt and the workspace fail together or not at all: one
          // transaction, its writes in order on its one connection.
          yield* transaction
            .run(
              Effect.all([
                jobStates.markJobFailed({
                  id: jobId,
                  errorCode: "queue_publish_failed",
                  errorMessage: toErrorMessage(error, "Failed to enqueue workspace build job."),
                }),
                workspaceAttempts.markAttemptFailed({
                  id: runId,
                }),
                // Only the queued workspace this attempt made: a stop or a restart since keeps
                // its status.
                workspaces.setWorkspaceStatus({
                  id: workspaceId,
                  status: "failed",
                  ifLatestRunId: runId,
                  ifStatusIn: ["queued"],
                }),
              ]),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `Workspace ${workspaceId} rollback writes failed after queue publish failure; state may be inconsistent.`,
                  cause,
                ),
              ),
            );

          return yield* new WorkspaceBadGatewayError({
            message: `Workspace ${workspaceId} was recorded but could not be queued.`,
          });
        }),
      ),
    );

  return {
    ...acceptedWorkspaceResponse(workspaceId, workspaceName, {
      registryId: body.registryId,
      repository: body.repository,
      tag: body.tag,
    }),
    runId,
    ...(body.launchId === undefined ? {} : { launchId: body.launchId }),
    ...(body.controlScope === undefined ? {} : { controlScope: body.controlScope }),
  } satisfies CreateWorkspaceResponse;
});

/**
 * The Linux user a workspace's SSH sessions run as, for `sshAsOwner`: its owner's own person, as
 * bound once at enrollment (`POST /v1/users/:id/person`), never a user the create names. The
 * create must agree with that binding: its capture owner map gives the person their bound uid,
 * and its `credentialsHome` is their bound uid and home. So no create, whatever it sends, can pick
 * another person's identity. Refusals name no path. Whether the user exists in the executor and
 * is one of its people, sealantd decides when a session opens; until then the gateway refuses
 * the session rather than run it as root.
 */
const refuseSshOwner = (
  code: "ssh-owner-unbound" | "ssh-owner-needs-owner-map" | "ssh-owner-mismatch",
  message: string,
) => new WorkspaceSshOwnerRefusedError({ code, message });

const ownerSshUser = (
  spec: {
    readonly sources: {
      readonly workspace:
        | {
            readonly kind: "capture";
            readonly ownerMap?:
              | { readonly people: ReadonlyArray<{ readonly id: string; readonly uid: number }> }
              | undefined;
          }
        | { readonly kind: string };
    };
    readonly runtime: {
      readonly credentialsHome?: { readonly path: string; readonly uid: number } | undefined;
    };
  },
  ownerUserId: string,
) =>
  Effect.gen(function* () {
    const binding = yield* withInternalError(
      (yield* UserRepo).getPersonBinding(ownerUserId),
      "Failed to read the owner's person binding.",
    );
    if (binding === undefined) {
      return yield* refuseSshOwner(
        "ssh-owner-unbound",
        "sshAsOwner: the workspace's owner is bound to no person (POST /v1/users/:id/person).",
      );
    }
    const source = spec.sources.workspace;
    const ownerMap = "ownerMap" in source ? source.ownerMap : undefined;
    if (source.kind !== "capture" || ownerMap === undefined) {
      return yield* refuseSshOwner(
        "ssh-owner-needs-owner-map",
        "sshAsOwner needs a capture source with an owner map: a workspace with one shared home runs SSH as root.",
      );
    }
    const inMap = ownerMap.people.find((person) => person.id === binding.personId);
    const home = spec.runtime.credentialsHome;
    if (
      inMap === undefined ||
      inMap.uid !== binding.uid ||
      home === undefined ||
      home.uid !== binding.uid ||
      home.path !== binding.home
    ) {
      return yield* refuseSshOwner(
        "ssh-owner-mismatch",
        "sshAsOwner: the owner map and credentialsHome must give the owner's bound person their own uid and home.",
      );
    }
    return String(binding.uid);
  });

/** `DELETE /v1/workspaces/:id/ssh-user`: the owner sets the workspace's SSH sessions to root. */
export const clearWorkspaceSshUser = Effect.fn("sealant.workspace.clear_ssh_user")(
  function* (input: { readonly workspaceId: string; readonly query: ClearWorkspaceSshUserQuery }) {
    yield* requireScopedWorkspace(input.workspaceId, input.query.ownerUserId);
    const workspace = yield* withInternalError(
      (yield* WorkspaceRepo).setWorkspaceSshUser({ id: input.workspaceId, sshUser: null }),
      "Failed to clear the workspace's SSH user.",
    );
    if (workspace === null) {
      return yield* new WorkspaceNotFoundError({
        message: `Workspace not found: ${input.workspaceId}`,
      });
    }
    return { workspaceId: workspace.id, sshUser: null } satisfies ClearWorkspaceSshUserResponse;
  },
);

export const renameWorkspace = Effect.fn("sealant.workspace.rename")(function* (input: {
  readonly workspaceId: string;
  readonly payload: RenameWorkspaceRequest;
}) {
  // Rename was addressed by id alone: any caller could rename any owner's workspace.
  yield* requireScopedWorkspace(input.workspaceId, input.payload.ownerUserId);
  const workspaces = yield* WorkspaceRepo;
  const workspace = yield* withInternalError(
    workspaces.setWorkspaceName({
      id: input.workspaceId,
      name: sanitizeWorkspaceName(input.payload.name),
    }),
    "Failed to rename workspace.",
  );

  if (workspace === null) {
    return yield* new WorkspaceNotFoundError({
      message: `Workspace not found: ${input.workspaceId}`,
    });
  }

  return {
    workspaceId: workspace.id,
    name: resolveStoredWorkspaceName(workspace),
    updatedAt: workspace.updatedAt.toISOString(),
  } satisfies RenameWorkspaceResponse;
});

export const listWorkspaces = Effect.fn("sealant.workspace.list")(function* (
  query: ListWorkspacesQuery,
) {
  const env = yield* ApiEnv;
  const workspaceLimit = yield* parseLimit({
    raw: query.limit,
    fallback: 25,
    max: 100,
    name: "limit",
  });

  const effectiveWorkspaceLimit =
    query.status === undefined ? workspaceLimit : Math.min(workspaceLimit * 4, 100);

  // By idempotency key: the owner's one workspace a create with that key made, or none.
  const workspaces =
    query.idempotencyKey === undefined
      ? yield* withInternalError(
          (yield* WorkspaceRepo).listWorkspaces({
            ownerUserId: query.ownerUserId,
            limit: effectiveWorkspaceLimit,
          }),
          "Failed to list workspaces.",
        )
      : yield* withInternalError(
          (yield* WorkspaceRepo)
            .getWorkspaceByIdempotencyKey({
              ownerUserId: query.ownerUserId,
              idempotencyKey: query.idempotencyKey,
            })
            .pipe(Effect.map((workspace) => (workspace === undefined ? [] : [workspace]))),
          "Failed to find the workspace by idempotency key.",
        );

  const latestRunIds = workspaces.flatMap((workspace) => {
    return workspace.latestRunId === null ? [] : [workspace.latestRunId];
  });

  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const workspaceRuntimeInstances = yield* WorkspaceRuntimeInstanceRepo;

  const attempts = yield* withInternalError(
    Effect.forEach(latestRunIds, (runId) =>
      workspaceAttempts.getAttemptById(runId).pipe(
        Effect.map((attempt): readonly [string, WorkspaceAttemptRecord | undefined] => {
          return [runId, attempt];
        }),
      ),
    ),
    "Failed to load workspace attempts.",
  );

  const attemptsByRunId = new Map(
    attempts.flatMap(([runId, attempt]) => {
      if (attempt === undefined) {
        return [];
      }

      return [[runId, attempt]];
    }),
  );

  const latestJobsByRunId = yield* withInternalError(
    workspaceBuildJobs.listLatestJobsByRunIds(latestRunIds),
    "Failed to load latest workspace build jobs.",
  );

  const runtimeInstancesByRunId = yield* withInternalError(
    workspaceRuntimeInstances
      .listRuntimeInstancesByRunIds(latestRunIds)
      .pipe(Effect.flatMap(currentWorkspaceRuntimes)),
    "Failed to load workspace runtime instances.",
  );
  const drainsByRunId = yield* withInternalError(
    (yield* WorkspaceCaptureDrainRepo).listByRunIds(latestRunIds),
    "Failed to load workspace capture drains.",
  );

  const sshGatewayConfig = resolveWorkspaceSshGatewayConfig(env);

  const items = workspaces
    .map((workspace) => {
      const runId = workspace.latestRunId ?? undefined;
      const runtimeInstance = runId === undefined ? undefined : runtimeInstancesByRunId.get(runId);

      return mapWorkspaceSummary(
        env,
        workspace,
        runId === undefined ? undefined : attemptsByRunId.get(runId),
        runId === undefined ? undefined : latestJobsByRunId.get(runId),
        runtimeInstance,
        sshGatewayConfig,
        executorIsRetained({
          runtimeInstance,
          retainedAt: runId === undefined ? undefined : drainsByRunId.get(runId)?.retainedAt,
          captureDrainState: runId === undefined ? undefined : drainsByRunId.get(runId)?.state,
        }),
      );
    })
    .filter((item) => (query.status === undefined ? true : item.status === query.status))
    .slice(0, workspaceLimit);

  return {
    items,
  } satisfies ListWorkspacesResponse;
});

/**
 * The workspace, when it belongs to the owner the caller named (CORE-03). A call that names no
 * owner finds nothing, before any lookup; a mismatch answers the same 404, so an id never reveals
 * that it exists for someone else.
 */
const requireScopedWorkspace = (workspaceId: string, ownerUserId: string | undefined) => {
  return Effect.gen(function* () {
    const scope = yield* ownerScopeOf(ownerUserId);
    if (scope.kind === "missing") {
      return yield* new WorkspaceNotFoundError({
        message: `Workspace not found: ${workspaceId} (${OWNER_REQUIRED_HINT})`,
      });
    }
    const workspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceById(workspaceId),
      "Failed to load workspace.",
    );
    if (workspace === undefined || !scopeAdmits(scope, workspace.ownerUserId)) {
      return yield* new WorkspaceNotFoundError({
        message: `Workspace not found: ${workspaceId}`,
      });
    }
    return workspace;
  });
};

export const getWorkspace = Effect.fn("sealant.workspace.get")(function* (
  workspaceId: string,
  ownerUserId: string | undefined,
) {
  const env = yield* ApiEnv;
  const workspace = yield* requireScopedWorkspace(workspaceId, ownerUserId);

  const sshGatewayConfig = resolveWorkspaceSshGatewayConfig(env);

  if (workspace.latestRunId === null) {
    return mapWorkspaceDetails(
      env,
      workspace,
      undefined,
      undefined,
      undefined,
      undefined,
      sshGatewayConfig,
      false,
    );
  }

  const workspaceAttemptRepo = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobRepo = yield* WorkspaceBuildJobRepo;
  const workspaceRuntimeInstanceRepo = yield* WorkspaceRuntimeInstanceRepo;

  const attempt = yield* withInternalError(
    workspaceAttemptRepo.getAttemptById(workspace.latestRunId),
    "Failed to load workspace attempt.",
  );
  const attemptSnapshot = yield* withInternalError(
    workspaceAttemptRepo.getAttemptSnapshotByRunId(workspace.latestRunId),
    "Failed to load workspace attempt snapshot.",
  );
  const latestJob = yield* withInternalError(
    workspaceBuildJobRepo.getLatestJobByRunId(workspace.latestRunId),
    "Failed to load latest workspace build job.",
  );
  const runtimeInstance = yield* withInternalError(
    workspaceRuntimeInstanceRepo
      .getRuntimeInstanceByRunId(workspace.latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load workspace runtime instance.",
  );
  const captureDrain = yield* withInternalError(
    (yield* WorkspaceCaptureDrainRepo).getByRunId(workspace.latestRunId),
    "Failed to load workspace capture drain.",
  );

  const details = mapWorkspaceDetails(
    env,
    workspace,
    attempt,
    latestJob,
    runtimeInstance,
    attemptSnapshot,
    sshGatewayConfig,
    executorIsRetained({
      runtimeInstance,
      retainedAt: captureDrain?.retainedAt,
      captureDrainState: captureDrain?.state,
    }),
  );
  const observed = mapWorkspaceCaptureDrain(
    captureDrain,
    runtimeInstance === undefined
      ? undefined
      : {
          ...runtimeInstance,
          // The launch identity the create named, recorded on this executor's attempt.
          launchId: attempt?.id === runtimeInstance.runId ? attempt.launchId : null,
        },
  );
  return observed === undefined ? details : { ...details, captureDrain: observed };
});

/**
 * The drain as last observed, for `WorkspaceDetails.captureDrain`: only what the worker
 * recorded (a state it observed, a schedule it planned), never an inference from a stop request.
 */
export const mapWorkspaceCaptureDrain = (
  row: WorkspaceCaptureDrainRecord | undefined,
  /** The run's executor: who the observation is about, and whether it can be restarted. */
  executor?: {
    readonly runId: string;
    readonly adapter: string | null;
    readonly resourceId: string | null;
    readonly reference: string | null;
    readonly launchId?: string | null;
  },
): WorkspaceCaptureDrain | undefined => {
  if (row === undefined || row.state === null) {
    return undefined;
  }
  const adapter = executor?.adapter;
  return {
    ...(executor === undefined || executor.adapter === null || executor.resourceId === null
      ? {}
      : {
          executor: {
            runId: executor.runId,
            adapter: executor.adapter,
            resourceId: executor.resourceId,
            ...(executor.reference === null ? {} : { reference: executor.reference }),
            ...(executor.launchId === null || executor.launchId === undefined
              ? {}
              : { launchId: executor.launchId }),
          },
        }),
    state: row.state,
    ...(row.detail === null ? {} : { detail: row.detail }),
    ...(row.observedAt === null ? {} : { observedAt: row.observedAt.toISOString() }),
    ...(row.preservationStartsAt === null
      ? {}
      : { preservationStartsAt: row.preservationStartsAt.toISOString() }),
    ...(row.discardRequestedAt === null || row.discardRequestedBy === null
      ? {}
      : {
          discard: {
            requestedBy: row.discardRequestedBy,
            requestedAt: row.discardRequestedAt.toISOString(),
          },
        }),
    ...(row.retainedAt === null || row.retainedAt === undefined
      ? {}
      : {
          retained: {
            since: row.retainedAt.toISOString(),
            reason: row.retainedReason ?? "not recorded",
            recoverable: runtimeRestartsRetainedExecutors(adapter),
            recoveryAttempts: row.recoveryAttempts ?? 0,
            ...(row.nextRecoveryAt === null || row.nextRecoveryAt === undefined
              ? {}
              : { nextRecoveryAt: row.nextRecoveryAt.toISOString() }),
            ...(row.lastRecoveryError === null || row.lastRecoveryError === undefined
              ? {}
              : { lastRecoveryError: row.lastRecoveryError }),
          },
        }),
    ...(row.completionExecutorId === null ||
    row.completionExecutorId === undefined ||
    row.completionEpoch === null ||
    row.completionEpoch === undefined ||
    row.completionCaptureN === null ||
    row.completionCaptureN === undefined ||
    row.completionAttestedAt === null ||
    row.completionAttestedAt === undefined
      ? {}
      : {
          completion: {
            executorId: row.completionExecutorId,
            epoch: row.completionEpoch,
            captureN: row.completionCaptureN,
            attestedAt: row.completionAttestedAt.toISOString(),
            ...(row.completionLaunchId === null || row.completionLaunchId === undefined
              ? {}
              : { launchId: row.completionLaunchId }),
            ...(row.completionSealedAt === null || row.completionSealedAt === undefined
              ? {}
              : { sealedAt: row.completionSealedAt.toISOString() }),
            ...(executorOriginFromStored(row.completionOrigin) === undefined
              ? {}
              : { origin: executorOriginFromStored(row.completionOrigin) }),
          },
        }),
  };
};

export const getWorkspaceSshTarget = Effect.fn("sealant.workspace.get_ssh_target")(
  function* (input: { readonly workspaceId: string; readonly headers: WorkspaceGatewayHeaders }) {
    const env = yield* ApiEnv;
    const expectedGatewayToken = revealed(env.WORKSPACE_SSH_GATEWAY_TOKEN)?.trim();

    if (expectedGatewayToken === undefined || expectedGatewayToken.length === 0) {
      return yield* new WorkspaceServiceUnavailableError({
        message: "Workspace SSH gateway token is not configured.",
      });
    }

    if (!gatewayTokenMatches(readGatewayToken(input.headers), expectedGatewayToken)) {
      return yield* new WorkspaceUnauthorizedError({
        message: "Invalid workspace SSH gateway token.",
      });
    }

    // The gateway token proves *the gateway* is a trusted caller; the principal id scopes *what it may
    // resolve* (gateway-spec §3.4). Per-workspace authorization lives here at the API, not the daemon.
    const principalId = readPrincipalId(input.headers);

    if (principalId === undefined || principalId.length === 0) {
      return yield* new WorkspaceUnauthorizedError({
        message: "Missing client principal for workspace SSH target.",
      });
    }

    const workspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceById(input.workspaceId),
      "Failed to load workspace.",
    );

    if (workspace === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `Workspace not found: ${input.workspaceId}`,
      });
    }

    // Owner-scoped authorization (ACL extension deferred): the principal must own this workspace.
    if (workspace.ownerUserId !== principalId) {
      return yield* new WorkspaceUnauthorizedError({
        message: "Principal is not authorized for this workspace.",
      });
    }

    // The key the connection logged in with must still be the principal's: once it is removed,
    // a connection opened with it gets no new channel, and the gateway ends it.
    const sshKeyFingerprint = input.headers["x-sealant-ssh-key-fingerprint"];
    if (sshKeyFingerprint !== undefined) {
      const sshKey = yield* withInternalError(
        (yield* SshKeyRepo).findActiveSshKeyByFingerprint(sshKeyFingerprint),
        "Failed to load the connection's SSH key.",
      );
      if (sshKey === undefined || sshKey.ownerUserId !== principalId) {
        return yield* new WorkspaceSshKeyNoLongerRegisteredError({
          message: "The SSH key this connection logged in with is no longer registered.",
        });
      }
    }

    // A workspace whose sessions run as a user goes only to a gateway that runs them so: an older
    // gateway would drop `user` and run the session as root.
    if (workspace.sshUser !== null && input.headers["x-sealant-gateway-ssh-user"] !== "1") {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} runs its SSH sessions as a user, which this SSH gateway cannot: upgrade the gateway with the API.`,
      });
    }

    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no active attempt with runtime metadata.`,
      });
    }

    const runtimeInstance = yield* withInternalError(
      (yield* WorkspaceRuntimeInstanceRepo)
        .getRuntimeInstanceByRunId(workspace.latestRunId)
        .pipe(Effect.flatMap(currentWorkspaceRuntime)),
      "Failed to load workspace runtime instance.",
    );

    if (
      runtimeInstance === undefined ||
      runtimeInstance.endpoint === null ||
      runtimeInstance.adapter === null ||
      runtimeInstance.resourceId === null ||
      runtimeInstance.reference === null ||
      // "ready" is the honest-readiness state (control socket accepting) — SSH-able, like "running".
      (runtimeInstance.status !== "running" && runtimeInstance.status !== "ready")
    ) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} runtime SSH target is not available.`,
      });
    }

    return {
      workspaceId: workspace.id,
      attemptId: workspace.latestRunId,
      runtime: {
        adapter: runtimeInstance.adapter,
        resourceId: runtimeInstance.resourceId,
        reference: runtimeInstance.reference,
        status: runtimeInstance.status,
        endpoint: runtimeInstance.endpoint,
      },
      sessionUser: workspace.sshUser,
      ...(sshKeyFingerprint === undefined ? {} : { sshKeyFingerprint }),
    } satisfies WorkspaceSshTarget;
  },
);

export const listWorkspaceAttempts = Effect.fn("sealant.workspace.list_attempts")(
  function* (input: { readonly workspaceId: string; readonly query: ListWorkspaceAttemptsQuery }) {
    const env = yield* ApiEnv;
    const limit = yield* parseLimit({
      raw: input.query.limit,
      fallback: 25,
      max: 100,
      name: "limit",
    });

    const workspace = yield* requireScopedWorkspace(input.workspaceId, input.query.ownerUserId);
    const workspaceRepo = yield* WorkspaceRepo;

    const links = yield* withInternalError(
      workspaceRepo.listWorkspaceAttemptLinks(workspace.id, limit),
      "Failed to load workspace attempt links.",
    );
    const runIds = links.map((link) => link.runId);

    const workspaceAttemptRepo = yield* WorkspaceAttemptRepo;
    const workspaceBuildJobRepo = yield* WorkspaceBuildJobRepo;
    const workspaceRuntimeInstanceRepo = yield* WorkspaceRuntimeInstanceRepo;

    const attempts = yield* withInternalError(
      Effect.forEach(runIds, (runId) =>
        workspaceAttemptRepo.getAttemptById(runId).pipe(
          Effect.map((attempt): readonly [string, WorkspaceAttemptRecord | undefined] => {
            return [runId, attempt];
          }),
        ),
      ),
      "Failed to load workspace attempts.",
    );
    const attemptsByRunId = new Map(
      attempts.flatMap(([runId, attempt]) => {
        if (attempt === undefined) {
          return [];
        }

        return [[runId, attempt]];
      }),
    );

    const latestJobsByRunId = yield* withInternalError(
      workspaceBuildJobRepo.listLatestJobsByRunIds(runIds),
      "Failed to load latest workspace build jobs.",
    );
    const runtimeInstancesByRunId = yield* withInternalError(
      workspaceRuntimeInstanceRepo
        .listRuntimeInstancesByRunIds(runIds)
        .pipe(Effect.flatMap(currentWorkspaceRuntimes)),
      "Failed to load workspace runtime instances.",
    );
    const drainsByRunId = yield* withInternalError(
      (yield* WorkspaceCaptureDrainRepo).listByRunIds(runIds),
      "Failed to load workspace capture drains.",
    );
    const sshGatewayConfig = resolveWorkspaceSshGatewayConfig(env);

    const items = links.flatMap((link) => {
      const attempt = attemptsByRunId.get(link.runId);

      if (attempt === undefined) {
        return [];
      }

      return [
        mapWorkspaceAttemptSummary(
          env,
          link,
          attempt,
          latestJobsByRunId.get(link.runId),
          runtimeInstancesByRunId.get(link.runId),
          sshGatewayConfig,
          executorIsRetained({
            runtimeInstance: runtimeInstancesByRunId.get(link.runId),
            retainedAt: drainsByRunId.get(link.runId)?.retainedAt,
            captureDrainState: drainsByRunId.get(link.runId)?.state,
          }),
        ),
      ];
    });

    return {
      items,
    } satisfies ListWorkspaceAttemptsResponse;
  },
);

export const listWorkspaceEvents = Effect.fn("sealant.workspace.list_events")(function* (input: {
  readonly workspaceId: string;
  readonly query: ListWorkspaceEventsQuery;
}) {
  const env = yield* ApiEnv;
  const limit = yield* parseLimit({
    raw: input.query.limit,
    fallback: 50,
    max: 200,
    name: "limit",
  });

  const workspace = yield* requireScopedWorkspace(input.workspaceId, input.query.ownerUserId);
  const workspaceRepo = yield* WorkspaceRepo;

  const links = yield* withInternalError(
    workspaceRepo.listWorkspaceAttemptLinks(workspace.id, limit),
    "Failed to load workspace attempt links.",
  );
  const runIds = links.map((link) => link.runId);

  const workspaceAttemptRepo = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobRepo = yield* WorkspaceBuildJobRepo;
  const workspaceRuntimeInstanceRepo = yield* WorkspaceRuntimeInstanceRepo;

  const attempts = yield* withInternalError(
    Effect.forEach(runIds, (runId) =>
      workspaceAttemptRepo.getAttemptById(runId).pipe(
        Effect.map((attempt): readonly [string, WorkspaceAttemptRecord | undefined] => {
          return [runId, attempt];
        }),
      ),
    ),
    "Failed to load workspace attempts.",
  );
  const attemptsByRunId = new Map(
    attempts.flatMap(([runId, attempt]) => {
      if (attempt === undefined) {
        return [];
      }

      return [[runId, attempt]];
    }),
  );
  const latestJobsByRunId = yield* withInternalError(
    workspaceBuildJobRepo.listLatestJobsByRunIds(runIds),
    "Failed to load latest workspace build jobs.",
  );
  const runtimeInstancesByRunId = yield* withInternalError(
    workspaceRuntimeInstanceRepo.listRuntimeInstancesByRunIds(runIds),
    "Failed to load workspace runtime instances.",
  );
  const sshGatewayConfig = resolveWorkspaceSshGatewayConfig(env);

  const events: WorkspaceEventDraft[] = [
    {
      workspaceId: workspace.id,
      type: "workspace.created",
      occurredAt: workspace.createdAt,
      message: "Workspace created.",
    },
  ];

  for (const link of links) {
    const attempt = attemptsByRunId.get(link.runId);

    if (attempt === undefined) {
      continue;
    }

    const latestJob = latestJobsByRunId.get(link.runId);
    const runtimeInstance = runtimeInstancesByRunId.get(link.runId);
    const runtimeEndpoint = resolveWorkspaceRuntime(runtimeInstance, {
      workspaceId: workspace.id,
      ...(sshGatewayConfig === undefined ? {} : { sshGateway: sshGatewayConfig }),
    })?.endpoint;

    events.push({
      workspaceId: workspace.id,
      attemptId: attempt.id,
      type: "attempt.queued",
      occurredAt: attempt.queuedAt,
      message: "Workspace attempt queued.",
      data: {
        relation: link.relation,
        triggerType: attempt.triggerType,
      },
    });

    if (attempt.startedAt !== null) {
      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: "attempt.running",
        occurredAt: attempt.startedAt,
        message: "Workspace attempt started.",
      });
    }

    if (
      latestJob !== undefined &&
      latestJob.publishedReference !== null &&
      latestJob.publishedDigestReference !== null &&
      latestJob.publishedDigest !== null
    ) {
      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: "image.published",
        occurredAt: latestJob.finishedAt ?? latestJob.updatedAt,
        message: "Workspace image published.",
        data: {
          reference: latestJob.publishedReference,
          digestReference: latestJob.publishedDigestReference,
          digest: latestJob.publishedDigest,
        },
      });
    }

    if (runtimeInstance !== undefined) {
      const runtimeOccurredAt =
        runtimeInstance.status === "running" || runtimeInstance.status === "ready"
          ? (runtimeInstance.launchedAt ?? runtimeInstance.updatedAt)
          : runtimeInstance.status === "pending"
            ? runtimeInstance.createdAt
            : (runtimeInstance.finishedAt ?? runtimeInstance.updatedAt);

      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: `runtime.${runtimeInstance.status}`,
        occurredAt: runtimeOccurredAt,
        message: `Runtime status updated to ${runtimeInstance.status}.`,
        data: {
          ...(runtimeInstance.adapter === null ? {} : { adapter: runtimeInstance.adapter }),
          ...(runtimeInstance.resourceId === null
            ? {}
            : { resourceId: runtimeInstance.resourceId }),
          ...(runtimeInstance.reference === null ? {} : { reference: runtimeInstance.reference }),
          ...(runtimeEndpoint === undefined ? {} : { endpoint: runtimeEndpoint }),
          ...(runtimeInstance.errorCode === null ? {} : { errorCode: runtimeInstance.errorCode }),
          ...(runtimeInstance.errorMessage === null
            ? {}
            : { errorMessage: runtimeInstance.errorMessage }),
        },
      });
    }

    if (attempt.status === "succeeded" && attempt.finishedAt !== null) {
      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: "attempt.succeeded",
        occurredAt: attempt.finishedAt,
        message: "Workspace attempt completed successfully.",
      });
    }

    if (attempt.status === "failed" && attempt.finishedAt !== null) {
      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: "attempt.failed",
        occurredAt: attempt.finishedAt,
        message: "Workspace attempt failed.",
      });
    }

    if (attempt.status === "cancelled" && attempt.finishedAt !== null) {
      events.push({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        type: "attempt.cancelled",
        occurredAt: attempt.finishedAt,
        message: "Workspace attempt was cancelled.",
        ...(attempt.cancelReason === null ? {} : { data: { cancelReason: attempt.cancelReason } }),
      });
    }
  }

  const items = [...events]
    .toSorted((left, right) => right.occurredAt.getTime() - left.occurredAt.getTime())
    .slice(0, limit)
    .map(toEventResponse);

  return {
    items,
  } satisfies ListWorkspaceEventsResponse;
});

interface ExecWorkspaceInput {
  readonly workspaceId: string;
  readonly payload: ExecWorkspaceRequest;
  /** For tests; defaults to the live channel (asked only for an exec as a user). */
  readonly processUserChannel?: ProcessUserChannel;
  /**
   * The request came on `POST /v1/workspaces/:id/exec-as-user`. `user` is honoured only there: on
   * `/exec` it is refused, so a client never learns to send it to a route an older control plane
   * would accept and ignore.
   */
  readonly asUser?: boolean;
}

/**
 * What every exec asks before its run exists, so a refusal leaves nothing behind: the owner, a
 * user only on the as-user route and in Mend's range, and a launched runtime.
 */
const admitExec = (input: ExecWorkspaceInput) =>
  Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
    const user = input.payload.user;
    if (user !== undefined && input.asUser !== true) {
      return yield* new WorkspaceConflictError({
        message: processUserOnLegacyRoute(user, `POST /v1/workspaces/${workspace.id}/exec-as-user`),
        code: PROCESS_USER_UNSUPPORTED_CODE,
      });
    }
    if (user !== undefined) {
      const refused = processUserNameRefusal(workspace.id, user);
      if (refused !== undefined) {
        return yield* new WorkspaceConflictError({
          message: refused,
          code: PROCESS_USER_UNSUPPORTED_CODE,
        });
      }
    }
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to exec in yet; wait for it to become ready.`,
      });
    }
    return workspace;
  });

/**
 * The workspace's ready executor, reachable from here, and for a user one whose daemon starts a
 * process as them (checked before the run exists); or the refusal that says why not.
 */
const requireReadyExecutor = (
  workspaceId: string,
  user: string | undefined,
  channel: ProcessUserChannel | undefined,
) =>
  Effect.gen(function* () {
    const executor = yield* withInternalError(
      resolveDaemonInstance(workspaceId),
      "Failed to load the workspace runtime.",
    );
    if (executor === undefined) {
      return yield* new WorkspaceConflictError({
        message:
          user === undefined
            ? `Workspace ${workspaceId} has no running executor to exec in.`
            : `Workspace ${workspaceId} has no running executor to run a process as '${user}' in.`,
        code: "workspace-not-running",
      });
    }
    if (user !== undefined) {
      const verdict = yield* checkProcessUser({
        workspaceId,
        instance: executor.instance,
        target: executor.target,
        user,
        ...(channel === undefined ? {} : { channel }),
      });
      if (verdict.kind === "refused") {
        return yield* new WorkspaceConflictError({
          message: verdict.message,
          code: PROCESS_USER_UNSUPPORTED_CODE,
        });
      }
      if (verdict.kind === "unanswered") {
        return yield* new WorkspaceBadGatewayError({ message: verdict.message });
      }
    }
    const target = executor.target;
    if (target === undefined) {
      return yield* new WorkspaceBadGatewayError({
        message: `sealant has no way to reach workspace ${workspaceId}'s executor from here (its control client is not configured for this runtime). Nothing was started.`,
      });
    }
    return {
      instance: executor.instance,
      target,
      asUserRun:
        user === undefined ? undefined : { user, checkedExecutorRunId: executor.instance.runId },
    };
  });

/** The commands as the run executes them: only the fields an exec sends, never the request. */
const execCommands = (payload: ExecWorkspaceRequest) =>
  payload.commands.map((command) => ({
    executable: command.executable,
    args: [...command.args],
    ...(command.cwd === undefined ? {} : { cwd: command.cwd }),
  }));

/**
 * Deterministic exec — run an ordered command list in the workspace, recorded as ONE run (a "check
 * run") on the same run-exec pipeline as harness runs. The run is created with
 * `harnessId: "exec"` and executed asynchronously by the worker under EXEC framing (see
 * `execWorkspaceRequestSchema` for the completed-vs-failed semantics); callers poll
 * `GET /v1/runs/:runId` and read exit codes / output from the run record.
 */
export const execWorkspace = Effect.fn("sealant.workspace.exec")(function* (
  input: ExecWorkspaceInput,
) {
  const workspace = yield* admitExec(input);
  const user = input.payload.user;
  // A run as a user goes to the as-user queue, never the legacy one.
  const asUserRun =
    user === undefined
      ? undefined
      : (yield* requireReadyExecutor(workspace.id, user, input.processUserChannel)).asUserRun;
  const runs = yield* RunRepo;
  const runId = `run_${yield* randomId}`;
  // The run and its dispatch commit together: the run is never `queued` with nothing to execute it.
  const run = yield* withInternalError(
    runs.createRun({
      id: runId,
      workspaceId: workspace.id,
      ownerUserId: input.payload.ownerUserId,
      harnessId: execRunHarnessId,
      mode: "one-shot",
      ...(asUserRun === undefined ? {} : { processUser: asUserRun.user }),
      dispatch: runExecDispatchOf(
        { runId, commands: execCommands(input.payload), ...asUserRun },
        yield* currentTraceCarrier,
      ),
    }),
    "Failed to create the exec run.",
  );
  yield* wakeDispatchedRun(run.id);

  return mapRun(run);
});

/**
 * The bounds of an exec in its request. `admission` bounds the checks before the run exists;
 * `budget`, the SDK's exec budget, is one deadline for the run from its creation to its read
 * back, of which `syncBack` is the credential sync-back's share.
 */
const EXEC_IN_REQUEST_BOUNDS = {
  admission: Duration.minutes(1),
  budget: Duration.minutes(30),
  syncBack: Duration.seconds(30),
} satisfies Record<string, Duration.Input>;

/**
 * Exec in the request, never queued (`POST /v1/workspaces/:id/exec-sync`): `execWorkspace`'s
 * admission, then the run is created, claimed and recorded inside this request with the worker's
 * recording, and the settled run is the answer, with each command's exit and the first
 * `EXEC_SYNC_OUTPUT_LIMIT_BYTES` of its stdout and stderr: completed with the last command's exit
 * code (a nonzero exit is data), or failed, with why, when the machinery broke or the budget ran
 * out. Past its budget, or when the client goes away or the API stops, no further command is sent
 * and the run fails; a command already started is not stopped and may still be running.
 */
export const execWorkspaceInRequest = Effect.fn("sealant.workspace.exec_and_wait")(function* (
  input: ExecWorkspaceInput & {
    /** For tests; defaults to `EXEC_IN_REQUEST_BOUNDS`. */
    readonly bounds?: Partial<Record<keyof typeof EXEC_IN_REQUEST_BOUNDS, Duration.Input>>;
  },
) {
  const env = yield* ApiEnv;
  const bounds = { ...EXEC_IN_REQUEST_BOUNDS, ...input.bounds };
  const { workspace, executor } = yield* admitExec(input).pipe(
    Effect.flatMap((admitted) =>
      requireReadyExecutor(admitted.id, input.payload.user, input.processUserChannel).pipe(
        Effect.map((ready) => ({ workspace: admitted, executor: ready })),
      ),
    ),
    Effect.timeoutOrElse({
      duration: bounds.admission,
      orElse: () =>
        Effect.fail(
          new WorkspaceBadGatewayError({
            message: `Workspace ${input.workspaceId} did not answer the exec's checks in time; nothing was started.`,
          }),
        ),
    }),
  );
  const asUserRun = executor.asUserRun;
  const runId = `run_${yield* randomId}`;
  // As the worker decides: the API always holds a cipher, one that refuses every call without the key.
  const credentialCipher =
    (revealed(env.SEALANT_CREDENTIALS_KEY)?.trim() ?? "") === ""
      ? undefined
      : yield* CredentialCipher;
  const answer = yield* executeExecRun({
    run: {
      id: runId,
      workspaceId: workspace.id,
      ownerUserId: input.payload.ownerUserId,
      harnessId: execRunHarnessId,
      mode: "one-shot",
      ...(asUserRun === undefined ? {} : { processUser: asUserRun.user }),
    },
    executor: {
      target: executor.target,
      attemptId: executor.instance.runId,
      launchCredentialInjections: executor.instance.launchCredentialInjections ?? [],
      ...(credentialCipher === undefined ? {} : { credentialCipher }),
    },
    commands: execCommands(input.payload),
    ...(asUserRun === undefined ? {} : { user: asUserRun.user }),
    budget: bounds.budget,
    syncBackDeadline: bounds.syncBack,
    outputLimitBytes: EXEC_SYNC_OUTPUT_LIMIT_BYTES,
  }).pipe(
    Effect.catchTags({
      ExecRunNotCreatedError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: "The exec run could not be created; nothing ran, so it is safe to ask again.",
          }),
        ),
      ExecRunUnsettledError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: `Exec run ${runId}'s outcome could not be recorded, and its commands may have run; do not run them again.`,
          }),
        ),
      ExecRunUnreadableError: () =>
        Effect.fail(
          new WorkspaceInternalServerError({
            message: `Exec run ${runId} settled but could not be read back; its commands may have run, so read it at GET /v1/runs/${runId} rather than running them again.`,
          }),
        ),
    }),
  );
  return { run: mapRun(answer.run), results: answer.commands } satisfies ExecWorkspaceSyncResponse;
});

/**
 * Bind (sealantd ADR-0014): point a standby workspace's working directory, or a bindable extra
 * mount, at one subdirectory of its root. Synchronous over the daemon's control connection; the
 * resulting set of live bindings is recorded on the workspace so every relaunch re-applies it.
 */
export const bindWorkspace = Effect.fn("sealant.workspace.bind")(function* (input: {
  readonly workspaceId: string;
  readonly payload: BindWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  if (workspace.latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no launched runtime to bind in yet; wait for it to become ready.`,
    });
  }
  const spec = yield* loadRecordedSpec(workspace.id, workspace.latestRunId);
  const mountPath = input.payload.mountPath ?? spec.runtime.workingDirectory;
  const bindable =
    (spec.sources.workspace.kind === "standby" && mountPath === spec.runtime.workingDirectory) ||
    spec.sources.mounts.some((mount) => mount.bindable && mount.mountPath === mountPath);
  if (!bindable) {
    return yield* new WorkspaceBadRequestError({
      message: `${mountPath} is not a bindable mount of workspace ${input.workspaceId}: only a standby working directory or a mount declared bindable can be bound.`,
    });
  }
  const subpath = input.payload.subpath.trim();
  if (subpath !== "") {
    const parsed = Schema.decodeUnknownResult(workspaceBindSchema)(
      { mountPath, subpath },
      { errors: "all" },
    );
    if (Result.isFailure(parsed)) {
      return yield* new WorkspaceBadRequestError({
        message: `Invalid bind: ${schemaIssues(parsed.failure)
          .map((issue) => issue.message)
          .join("; ")}`,
      });
    }
  }
  const address = yield* resolveDaemonAddress(workspace.id).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  if (address === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no ready runtime to bind in.`,
    });
  }
  const connections = yield* DaemonConnections;
  yield* connections
    .withSession(address, (daemon) => daemon.bindMount(mountPath, subpath))
    .pipe(
      Effect.mapError(
        (error) =>
          new WorkspaceConflictError({
            message: `The workspace runtime refused the bind: ${error.message}`,
          }),
      ),
    );
  const binds = [
    ...workspace.binds.filter((bind) => bind.mountPath !== mountPath),
    ...(subpath === "" ? [] : [{ mountPath, subpath }]),
  ];
  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceBinds({ id: workspace.id, binds }),
    "Failed to record the workspace bindings.",
  );
  return { binds };
});

/**
 * Flush captures (sealantd ADR-0015): a capture, then ship and register everything staged.
 * Synchronous over the daemon's control connection; the reply is the daemon's capture status.
 * The caller's `kind` (default `suspend`), `deadlineMs` and `graceMs` go to the daemon as asked.
 */
export const flushWorkspaceCapture = (input: {
  readonly workspaceId: string;
  readonly payload: FlushWorkspaceCaptureRequest;
}) =>
  withCaptureTarget(
    { workspaceId: input.workspaceId, ownerUserId: input.payload.ownerUserId, verb: "flush" },
    // A FINAL's sweep closes the connection that carried it: its answer is read again over a new
    // one (and the FINAL asked again when the daemon is not at one), never the close reported.
    // Every answer is recorded as it arrives, and when a later one is lost the last received is
    // returned (review 6 #4).
    ({ target }, runId) =>
      Effect.gen(function* () {
        const recorder = yield* apiObservationRecorder(runId);
        return yield* captureFlushAnswer(target, captureFlushRequestOf(input.payload), {
          recorder,
          roundTripTimeoutMs: API_CAPTURE_ROUND_TRIP_MS,
        });
      }),
  );

/** How long the API waits on one capture round trip; its observation fence outlives it. */
const API_CAPTURE_ROUND_TRIP_MS = 55 * 60_000;

/**
 * Every capture status sealant relays from an executor is evidence about its disk (review 5 #3,
 * decision 14), recorded against the run's executor as it arrives, before anything else is asked
 * or the answer is returned — at stop, at attestation and at every deletion it counts, whoever
 * asked. Fenced (review 6 #5): the observation is marked in flight in the drain record BEFORE the
 * request is sent, so until its answer is durably recorded nothing sealant holds of the executor
 * counts as current. A fence that cannot be opened: nothing is asked (the route fails). An answer
 * that cannot be recorded is still returned — the caller received it — and its fence stays open.
 * Each fallback is for a failed database write; a defect is not one, and fails the route.
 */
const apiObservationRecorder = (runId: string) =>
  Effect.gen(function* () {
    const drains = yield* WorkspaceCaptureObservationRepo;
    return {
      open: Effect.gen(function* () {
        const token = randomUUID();
        const opened = yield* drains.openObservation({
          runId,
          token,
          ttlMs: API_CAPTURE_ROUND_TRIP_MS + OBSERVATION_FENCE_MARGIN_MS,
        });
        if ("refused" in opened) {
          // Its removal was authorized on the evidence as it stood (decision 21): nothing
          // asked after that is admitted.
          yield* Effect.logWarning(
            `Capture observation of run ${runId} refused: its executor ${opened.refused === "deleting" ? "is being removed" : "was removed"}; nothing is asked of its daemon.`,
          );
          return undefined;
        }
        return { token };
      }).pipe(
        Effect.catch((cause) =>
          Effect.logError(
            `Capture observation of run ${runId} could not be marked in flight; nothing is asked of its daemon.`,
            cause,
          ).pipe(Effect.as(undefined)),
        ),
      ),
      record: (fence, report, atMs) =>
        drains
          .recordStatus({
            runId,
            status: storedCaptureStatus(report),
            observedAt: new Date(atMs),
            fence: fence.token,
          })
          .pipe(
            Effect.as(true),
            Effect.catch((cause) =>
              Effect.logError(
                `Capture observation of run ${runId} could not be recorded; the answer is returned, and its observation stays unresolved: nothing sealant holds of this executor counts as current until a later one is recorded.`,
                cause,
              ).pipe(Effect.as(false)),
            ),
          ),
      close: (fence) =>
        drains
          .closeObservation({ runId, token: fence.token })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                `Capture observation of run ${runId} received nothing and could not be resolved; it stays in flight until a later observation resolves it.`,
                cause,
              ),
            ),
          ),
      end: (fence) =>
        drains
          .endObservation({ runId, token: fence.token })
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning(
                `Capture observation of run ${runId} could not be recorded, and ending it failed too; it stays in flight until it lapses and a later observation resolves it.`,
                cause,
              ),
            ),
          ),
    } satisfies CaptureObservationRecorder;
  });

/** The flush request → the daemon's: `suspend` unless the caller asked for `final`. */
const captureFlushRequestOf = (payload: FlushWorkspaceCaptureRequest): CaptureFlushRequest => ({
  kind: payload.kind ?? "suspend",
  ...(payload.deadlineMs === undefined ? {} : { deadlineMs: payload.deadlineMs }),
  ...(payload.graceMs === undefined ? {} : { graceMs: payload.graceMs }),
});

/**
 * Capture status (sealantd `capture.status`): the daemon's queue as it stands, nothing flushed.
 * Synchronous over the daemon's control connection; what a drain polls between flushes.
 */
export const getWorkspaceCaptureStatus = (input: {
  readonly workspaceId: string;
  readonly query: GetWorkspaceCaptureStatusQuery;
}) =>
  withCaptureTarget(
    { workspaceId: input.workspaceId, ownerUserId: input.query.ownerUserId, verb: "read" },
    ({ target }, runId) =>
      Effect.gen(function* () {
        const recorder = yield* apiObservationRecorder(runId);
        return yield* captureStatusAnswer(target, recorder, API_CAPTURE_ROUND_TRIP_MS);
      }),
  );

/**
 * Re-plan captures (sealantd 0.15 `capture.replan`, the claim hook): the daemon re-fetches its
 * plan with no worktree named, delta-materialises it, and captures under the answered worktree
 * and epoch from then on. Synchronous over the daemon's control connection; idempotent.
 */
export const replanWorkspaceCapture = Effect.fn("sealant.workspace.replan_capture")(
  function* (input: {
    readonly workspaceId: string;
    readonly payload: ReplanWorkspaceCaptureRequest;
  }) {
    const expected = input.payload.expectedOwnerMap;
    if (expected !== undefined) {
      yield* requireLaunchOwnerMap({
        workspaceId: input.workspaceId,
        ownerUserId: input.payload.ownerUserId,
        expected,
      });
    }
    // On record before the claim is sent: a claim whose outcome is unknown still counts, so a
    // host VM's "nothing to save" never releases an executor someone may have claimed.
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
    // The claimed executor's control scope, where the claimer serves its sockets.
    let controlScope: string | null = null;
    if (workspace.latestRunId !== null) {
      const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
      yield* withInternalError(
        runtimeInstances.markCaptureClaimed({ runId: workspace.latestRunId }),
        "Failed to record the claim.",
      );
      const claimed = yield* withInternalError(
        runtimeInstances.getRuntimeInstanceByRunId(workspace.latestRunId),
        "Failed to load the workspace runtime.",
      );
      controlScope = recordedControlScope(claimed) ?? null;
    }
    const replanned = yield* withCaptureDaemon(
      { workspaceId: input.workspaceId, ownerUserId: input.payload.ownerUserId, verb: "re-plan" },
      (daemon) => daemon.captureReplan(),
    );
    return controlScope === null ? replanned : { ...replanned, controlScope };
  },
);

/**
 * A claim (re-plan) that names the owner map it needs runs only on an executor launched with
 * exactly that map, "none" included: sealantd reads its map only at boot, so a standby restores
 * under the one it booted with. Compared as the daemon receives them (`encodeCaptureOwnerMap`,
 * people in id order), from the spec the workspace last launched from. Refused before the daemon
 * is reached.
 */
const requireLaunchOwnerMap = (input: {
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly expected: NonNullable<ReplanWorkspaceCaptureRequest["expectedOwnerMap"]> | null;
}) =>
  Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.ownerUserId);
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to re-plan yet; wait for it to become ready.`,
      });
    }
    const spec = yield* loadRecordedSpec(workspace.id, workspace.latestRunId);
    const source = spec.sources.workspace;
    const launched = source.kind === "capture" ? source.ownerMap : undefined;
    const want = input.expected === null ? "none" : encodeCaptureOwnerMap(input.expected);
    const have = launched === undefined ? "none" : encodeCaptureOwnerMap(launched);
    if (want !== have) {
      return yield* new WorkspaceConflictError({
        code: "owner-map-mismatch",
        message: `Workspace ${input.workspaceId} was launched with ${launched === undefined ? "no owner map" : `the owner map ${have}`}, not ${input.expected === null ? "none" : want}; its daemon reads the map only at boot, so a claim would restore under the wrong owners. Nothing was re-planned: launch an executor with the map this claim needs.`,
      });
    }
  });

/**
 * The shared gate of the synchronous capture commands: the workspace must be owned, launched,
 * capture-sourced and have a ready daemon; `use` then runs against that daemon over a pooled
 * connection, and any runtime failure surfaces as a conflict naming the verb.
 */
const withCaptureDaemon = <A, R = never>(
  input: { readonly workspaceId: string; readonly ownerUserId: string; readonly verb: string },
  use: (daemon: DaemonRpc, runId: string) => Effect.Effect<A, SealantError, R>,
) =>
  withCaptureTarget(input, (address, runId) =>
    Effect.gen(function* () {
      const connections = yield* DaemonConnections;
      return yield* connections.withSession(address, (daemon) => use(daemon, runId));
    }),
  );

/**
 * `withCaptureDaemon`, handing over the daemon's address for callers that connect themselves,
 * and the run whose executor that daemon is (its evidence is recorded against it). A flush and
 * a status read connect themselves: a FINAL's sweep closes the connection that carried it.
 */
const withCaptureTarget = <A, R>(
  input: { readonly workspaceId: string; readonly ownerUserId: string; readonly verb: string },
  use: (
    address: DaemonAddress,
    runId: string,
  ) => Effect.Effect<A, SealantError | CaptureObservationUnrecordedError, R>,
) => {
  return Effect.gen(function* () {
    const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.ownerUserId);
    if (workspace.latestRunId === null) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no launched runtime to ${input.verb} yet; wait for it to become ready.`,
      });
    }
    const runId = workspace.latestRunId;
    const spec = yield* loadRecordedSpec(workspace.id, runId);
    if (spec.sources.workspace.kind !== "capture") {
      return yield* new WorkspaceBadRequestError({
        message: `Workspace ${input.workspaceId} is not capture-sourced; only a capture workspace (sealantd ADR-0015) has captures to ${input.verb}.`,
      });
    }
    const address = yield* resolveDaemonAddress(workspace.id).pipe(
      Effect.catch(() => Effect.succeed(undefined)),
    );
    if (address === undefined) {
      return yield* new WorkspaceConflictError({
        message: `Workspace ${input.workspaceId} has no ready runtime to ${input.verb}.`,
      });
    }
    return yield* use(address, runId).pipe(
      Effect.mapError((error) =>
        error instanceof CaptureObservationUnrecordedError
          ? new WorkspaceInternalServerError({
              message: `sealant could not record the ${input.verb}'s answer, so nothing was asked of the workspace runtime: ${error.message}`,
            })
          : new WorkspaceConflictError({
              message: `The workspace runtime refused the ${input.verb}: ${error.message}`,
            }),
      ),
    );
  });
};

/** The spec a workspace last launched from: the attempt snapshot, else the build job's request. */
export const loadRecordedSpec = Effect.fn("sealant.workspace.load_spec")(function* (
  workspaceId: string,
  runId: string,
) {
  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const previousJob = yield* withInternalError(
    workspaceBuildJobs.getLatestJobByRunId(runId),
    "Failed to load the latest workspace build job.",
  );
  const snapshot = yield* withInternalError(
    workspaceAttempts.getAttemptSnapshotByRunId(runId),
    "Failed to load the workspace attempt snapshot.",
  );
  const specPayload =
    snapshot?.resolvedSpecPayload ?? snapshot?.userSpecPayload ?? previousJob?.requestPayload;
  if (specPayload === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${workspaceId} has no recorded spec.`,
    });
  }
  return yield* parseWorkspaceSpec(specPayload);
});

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

/**
 * Whether a completion attestation names THIS executor's launch (decision 5: a seal names the
 * immutable launch identity of the one physical executor that made it, and never transfers). When
 * the create named a launch (`launchId` on the attempt), the attestation must name the same one;
 * one that names none, or another, is ignored. When the create named none, an attestation that
 * names one cannot be matched to anything and is ignored too. Otherwise the executor match stands.
 */
export const attestationCoversLaunch = (
  attestation: { readonly launchId?: string | undefined },
  recordedLaunchId: string | null,
  executorMatch: { readonly covers: true } | { readonly covers: false; readonly reason: string },
): { readonly covers: true } | { readonly covers: false; readonly reason: string } => {
  if (!executorMatch.covers) {
    return executorMatch;
  }
  if (recordedLaunchId !== null && attestation.launchId === undefined) {
    return {
      covers: false,
      reason: `the attestation names no launch, and this executor was launched as ${recordedLaunchId}`,
    };
  }
  if (attestation.launchId !== undefined && attestation.launchId !== recordedLaunchId) {
    return {
      covers: false,
      reason:
        recordedLaunchId === null
          ? `the attestation names launch ${attestation.launchId}, and this executor's create named none`
          : `the attestation names launch ${attestation.launchId}, not this executor's launch ${recordedLaunchId}`,
    };
  }
  return { covers: true };
};

/** The state of an idempotent create, by its key (see `workspaceCreateStateSchema`). */
const workspaceCreateState = (ownerUserId: string, idempotencyKey: string) =>
  Effect.gen(function* () {
    const reservation = yield* withInternalError(
      (yield* WorkspaceCreateReservationRepo).get({ ownerUserId, idempotencyKey }),
      "Failed to read the create's idempotency key.",
    );
    if (reservation?.state === "cancelled") {
      return { idempotencyKey, state: "cancelled" as const };
    }
    const workspace = yield* withInternalError(
      (yield* WorkspaceRepo).getWorkspaceByIdempotencyKey({ ownerUserId, idempotencyKey }),
      "Failed to load the workspace by idempotency key.",
    );
    if (workspace !== undefined) {
      const finished = yield* workspaceCreateFinished(workspace);
      const runId = workspace.latestRunId;
      const attempt =
        runId === null
          ? undefined
          : yield* withInternalError(
              (yield* WorkspaceAttemptRepo).getAttemptById(runId),
              "Failed to load the workspace attempt.",
            );
      return {
        idempotencyKey,
        state: finished ? ("found" as const) : ("pending" as const),
        workspaceId: workspace.id,
        ...(finished && runId !== null ? { runId } : {}),
        ...(finished && attempt?.launchId !== null && attempt?.launchId !== undefined
          ? { launchId: attempt.launchId }
          : {}),
      };
    }
    if (reservation === undefined) {
      return { idempotencyKey, state: "none" as const };
    }
    // Pending (a create in flight, or one that died before it committed), or created whose
    // workspace is gone: nothing launches from it now either way.
    return {
      idempotencyKey,
      state: reservation.state === "pending" ? ("pending" as const) : ("none" as const),
      ...(reservation.launchId === null ? {} : { launchId: reservation.launchId }),
    };
  });

/** `GET /v1/workspaces/idempotency-keys/:idempotencyKey`: what became of an idempotent create. */
export const getWorkspaceCreate = (input: {
  readonly idempotencyKey: string;
  readonly ownerUserId: string;
}) =>
  workspaceCreateState(input.ownerUserId, input.idempotencyKey).pipe(
    Effect.map((state): WorkspaceCreateState => state),
  );

/**
 * `POST /v1/workspaces/idempotency-keys/:idempotencyKey/cancel`: make sure the create with this
 * key never commits. A pending or unknown key becomes `cancelled` for good (a delayed request
 * with it is refused); a committed one answers `found`, and the caller stops that workspace.
 */
export const cancelWorkspaceCreate = Effect.fn("sealant.workspace.cancel_create")(
  function* (input: {
    readonly idempotencyKey: string;
    readonly payload: CancelWorkspaceCreateRequest;
  }) {
    const ownerUserId = input.payload.ownerUserId;
    const idempotencyKey = input.idempotencyKey;
    // A committed create stays committed: cancelling it would refuse its own replays.
    const before = yield* workspaceCreateState(ownerUserId, idempotencyKey);
    if (before.state === "found") {
      return before satisfies WorkspaceCreateState;
    }
    const reservation = yield* withInternalError(
      (yield* WorkspaceCreateReservationRepo).cancel({ ownerUserId, idempotencyKey }),
      "Failed to cancel the create's idempotency key.",
    );
    if (reservation.state === "cancelled") {
      yield* Effect.logInfo(
        `Workspace create with idempotency key ${idempotencyKey} (owner ${ownerUserId}) cancelled; no create with it commits.`,
      );
      return { idempotencyKey, state: "cancelled" } satisfies WorkspaceCreateState;
    }
    // It committed between the read and the cancel.
    return (yield* workspaceCreateState(
      ownerUserId,
      idempotencyKey,
    )) satisfies WorkspaceCreateState;
  },
);

/**
 * Async stop (202): record the stop intent, then enqueue the teardown for the worker, which
 * removes the container via the runtime adapter and records the terminal "stopped" state.
 * Idempotent: stopping a workspace that is already stopped is a no-op 202.
 */
export const stopWorkspace = Effect.fn("sealant.workspace.stop")(function* (input: {
  readonly workspaceId: string;
  readonly payload: StopWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  const discard = input.payload.discardUnsaved === true;
  const attestation = input.payload.completion;

  // A discard, or a completion attestation, is accepted on a workspace whose stop was already
  // recorded: that is exactly the workspace a drain keeps because its work is not confirmed
  // saved (the stop is enqueued again so the worker reconsiders it at once).
  if (workspace.status === "stopped" && !discard && attestation === undefined) {
    const response: StopWorkspaceResponse = { workspaceId: workspace.id, status: "stopped" };
    return response;
  }

  const latestRunId = workspace.latestRunId;
  if (latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no launched runtime to stop yet.`,
    });
  }

  // Stop targets a live runtime. Before its image is built there is none: the launch's build
  // job is cancelled instead (the worker building it stops at its next progress write, and its
  // fenced success can no longer land), and the run ends `cancelled`. After a failed build
  // there is nothing to stop, and the stop answers so. Between a build that succeeded and the
  // runtime's first row there is still nothing to stop: that is refused, as the launch would
  // race a recorded stop.
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const instance = yield* withInternalError(
    runtimeInstances
      .getRuntimeInstanceByRunId(latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load the workspace runtime.",
  );
  if (instance === undefined) {
    const jobs = yield* WorkspaceBuildJobRepo;
    const jobsWorkspaceBuildJobState = yield* WorkspaceBuildJobStateRepo;
    const latestJob = yield* withInternalError(
      jobs.getLatestJobByRunId(latestRunId),
      "Failed to load the workspace build job.",
    );
    const cancelled =
      latestJob === undefined || (latestJob.status !== "queued" && latestJob.status !== "running")
        ? null
        : yield* withInternalError(
            jobsWorkspaceBuildJobState.cancelUnbuiltJob({
              id: latestJob.id,
              errorCode: "launch-stopped",
              errorMessage:
                "The workspace was stopped before its image was built; nothing was launched.",
            }),
            "Failed to cancel the workspace build job.",
          );
    if (cancelled !== null) {
      yield* withInternalError(
        (yield* WorkspaceAttemptRepo).markAttemptCancelled({
          id: latestRunId,
          cancelReason: "stopped before its image was built",
        }),
        "Failed to record the cancelled launch.",
      );
      yield* Effect.logInfo(
        `Workspace ${workspace.id}: ${input.payload.ownerUserId} stopped run ${latestRunId} before its image was built; its build job ${cancelled.id} was cancelled and nothing launches.`,
      );
      const response: StopWorkspaceResponse = { workspaceId: workspace.id, status: "cancelled" };
      return response;
    }
    // A launch whose build failed (or was cancelled by an earlier stop) ended before any
    // runtime: nothing runs and nothing will, so the stop has nothing to do. Refusing it as
    // "still launching" left a caller retrying a stop that could never be accepted.
    if (latestJob?.status === "failed") {
      const response: StopWorkspaceResponse = {
        workspaceId: workspace.id,
        status: latestJob.errorCode === "launch-stopped" ? "cancelled" : "failed",
      };
      return response;
    }
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is still launching; stop it once the runtime is up.`,
    });
  }

  // The control plane that owns the capture store attests a sealed FINAL of the executor:
  // recorded only when it names THIS executor and nothing sealant observed from it contradicts it
  // (an older epoch, a later capture, or a report that its work is not saved made after the
  // seal: received evidence beats stored evidence), and then it lets that executor's disk go
  // once it has ended.
  let completion: StopWorkspaceResponse["completion"];
  if (attestation !== undefined) {
    const drains = yield* WorkspaceCaptureDrainRepo;
    const existing = yield* withInternalError(
      drains.getByRunId(latestRunId),
      "Failed to load workspace capture drain.",
    );
    const attempt = yield* withInternalError(
      (yield* WorkspaceAttemptRepo).getAttemptById(latestRunId),
      "Failed to load the workspace attempt.",
    );
    const sealedAtMs =
      attestation.sealedAt === undefined ? undefined : Date.parse(attestation.sealedAt);
    const covers =
      sealedAtMs !== undefined && Number.isNaN(sealedAtMs)
        ? {
            covers: false as const,
            reason: `the attestation's seal time (${attestation.sealedAt ?? ""}) is not a time`,
          }
        : attestationCoversLaunch(
            attestation,
            attempt?.launchId ?? null,
            // The seal must cover every unsaved answer on record no later one covers, not
            // only the latest (review 9 #4).
            attestationCoversObservations(
              {
                executorId: attestation.executorId,
                epoch: attestation.epoch,
                captureN: attestation.captureN,
                sealedAtMs,
                origin: attestation.origin,
              },
              {
                runId: latestRunId,
                resourceId: instance.resourceId,
                reference: instance.reference,
              },
              observedCaptureFromStored(existing?.lastStatus, existing?.lastStatusAt?.getTime()),
              (existing?.unsavedStatuses ?? []).map((member) =>
                observedCaptureFromStored(member.status, undefined),
              ),
            ),
          );
    if (covers.covers) {
      yield* withInternalError(
        drains.attestCompletion({
          runId: latestRunId,
          executorId: attestation.executorId,
          epoch: attestation.epoch,
          captureN: attestation.captureN,
          attestedBy: input.payload.ownerUserId,
          ...(attestation.launchId === undefined ? {} : { launchId: attestation.launchId }),
          ...(sealedAtMs === undefined ? {} : { sealedAt: new Date(sealedAtMs) }),
          ...(attestation.origin === undefined ? {} : { origin: { ...attestation.origin } }),
        }),
        "Failed to record the completion attestation.",
      );
      completion = { outcome: "accepted" };
      yield* Effect.logInfo(
        `Workspace ${workspace.id}: ${input.payload.ownerUserId} attested a sealed final capture of run ${latestRunId}'s executor ${attestation.executorId} (epoch ${String(attestation.epoch)}, capture ${String(attestation.captureN)}); recorded.`,
      );
    } else {
      completion = { outcome: "ignored", detail: covers.reason };
      yield* Effect.logWarning(
        `Workspace ${workspace.id}: a completion attestation for run ${latestRunId} was ignored: ${covers.reason}. The executor is kept until its work is confirmed saved.`,
      );
    }
  }

  if (discard) {
    // The audit, and the durable intent every stop path honours (the lifecycle stop, and the
    // reaper that re-drives a lost one): the owner asked to discard this runtime's unsaved
    // captures. This is the request; the worker records the termination once it happened.
    const drains = yield* WorkspaceCaptureDrainRepo;
    yield* withInternalError(
      drains.requestDiscard({ runId: latestRunId, requestedBy: input.payload.ownerUserId }),
      "Failed to record the discard of the workspace's unsaved captures.",
    );
    yield* Effect.logWarning(
      `Workspace ${workspace.id}: owner ${input.payload.ownerUserId} requested that the unsaved captures of run ${latestRunId} be discarded (discard requested); the stop is enqueued, and the worker ends the runtime without a drain.`,
    );
  }

  // Durable stop intent BEFORE the enqueue: the stored "stopped" status is the reaper's
  // convergence anchor. If the queue message is lost or dead-letters, the expiry reaper sees a
  // live container on a stopped workspace and re-drives the teardown — the container can never
  // outlive an acknowledged stop.
  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceStatus({ id: workspace.id, status: "stopped" }),
    "Failed to record the workspace stop.",
  );
  // Nothing short is asked of a stopping executor: its idle pooled connections close now.
  yield* (yield* DaemonConnections).evict(latestRunId);

  const publisher = yield* WorkspaceLifecyclePublisherService;
  const requestTrace = yield* currentTraceCarrier;
  yield* publisher
    .publishStopRequested({
      workspaceId: workspace.id,
      runId: latestRunId,
      stopReason: "user",
      trace: requestTrace,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          // The intent is already recorded, so even on 502 the reaper converges the container;
          // the error still surfaces because the broker being down is worth knowing about.
          new WorkspaceBadGatewayError({
            message: toErrorMessage(error, "Failed to enqueue the workspace stop."),
          }),
      ),
    );

  const response: StopWorkspaceResponse = {
    workspaceId: workspace.id,
    status: mapStoredWorkspaceStatus(workspace.status),
    ...(completion === undefined ? {} : { completion }),
  };
  return response;
});

/**
 * Async recover (202): make a recovery attempt of the workspace's RETAINED executor due now (its
 * disk holds work not confirmed saved). The worker restarts it on its own disk where the runtime
 * can (Docker), drains it with a FINAL flush and only then removes it; elsewhere it reports what
 * can be done. Nothing retained for the current run = `not-retained`, nothing done.
 */
export const recoverWorkspace = Effect.fn("sealant.workspace.recover")(function* (input: {
  readonly workspaceId: string;
  readonly payload: RecoverWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);
  const latestRunId = workspace.latestRunId;
  if (latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has never launched a runtime.`,
    });
  }
  const drains = yield* WorkspaceCaptureRecoveryRepo;
  const row = yield* withInternalError(
    drains.requestRecovery(latestRunId),
    "Failed to request the recovery of the workspace's retained executor.",
  );
  if (row === undefined) {
    const response: RecoverWorkspaceResponse = {
      workspaceId: workspace.id,
      state: "not-retained",
    };
    return response;
  }
  const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;
  const instance = yield* withInternalError(
    runtimeInstances
      .getRuntimeInstanceByRunId(latestRunId)
      .pipe(Effect.flatMap(currentWorkspaceRuntime)),
    "Failed to load the workspace runtime.",
  );
  // The recovery acts on an executor another trace launched: link to that launch.
  yield* linkToLaunch(instance);
  const recoverable = runtimeRestartsRetainedExecutors(instance?.adapter);
  // Recorded, or read off the endpoint of an executor launched before it was recorded.
  const controlScope = recordedControlScope(instance);
  yield* Effect.logWarning(
    `Workspace ${workspace.id}: ${input.payload.ownerUserId} asked to recover run ${latestRunId}'s retained executor (${instance?.adapter ?? "unknown runtime"}); a recovery attempt is due now${recoverable ? "" : " (this runtime cannot restart it; it is reported and kept)"}.`,
  );
  const response: RecoverWorkspaceResponse = {
    workspaceId: workspace.id,
    state: "requested",
    recoverable,
    // A recovery boot dials only capture.sock in it.
    ...(controlScope === undefined ? {} : { controlScope }),
  };
  return response;
});

/**
 * Async restart (202): stop the current runtime (if any) and drive a fresh launch from the same
 * resolved spec — a new attempt, a new container, no filesystem carry-over. The stop is enqueued
 * FIRST so a failure leaves the workspace untouched; a failure after it leaves the workspace
 * stopped (honest state, retryable), never two live containers.
 */
export const restartWorkspace = Effect.fn("sealant.workspace.restart")(function* (input: {
  readonly workspaceId: string;
  readonly payload: RestartWorkspaceRequest;
}) {
  const env = yield* ApiEnv;
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);

  if (workspace.latestRunId === null) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has never launched; there is no recorded spec to relaunch from.`,
    });
  }
  const previousRunId = workspace.latestRunId;

  const workspaces = yield* WorkspaceRepo;
  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const workspaceBuildJobsWorkspaceBuildJobState = yield* WorkspaceBuildJobStateRepo;

  const previousAttempt = yield* withInternalError(
    workspaceAttempts.getAttemptById(previousRunId),
    "Failed to load the latest workspace attempt.",
  );
  if (previousAttempt?.status === "queued" || previousAttempt?.status === "running") {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is mid-launch; wait for the current attempt to finish before restarting.`,
    });
  }

  const previousJob = yield* withInternalError(
    workspaceBuildJobs.getLatestJobByRunId(previousRunId),
    "Failed to load the latest workspace build job.",
  );
  const snapshot = yield* withInternalError(
    workspaceAttempts.getAttemptSnapshotByRunId(previousRunId),
    "Failed to load the workspace attempt snapshot.",
  );

  const specPayload =
    snapshot?.resolvedSpecPayload ?? snapshot?.userSpecPayload ?? previousJob?.requestPayload;
  if (previousJob === undefined || specPayload === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} has no recorded spec to relaunch from.`,
    });
  }
  const recordedSpec = yield* parseWorkspaceSpec(specPayload);
  const previousScope = previousJob.imageScope;
  const imageScope = yield* authorizeImageScope({
    ownerUserId: input.payload.ownerUserId,
    ...(previousScope?.kind === "resource-domain" ? { imageScopeId: previousScope.domainId } : {}),
  });
  if (previousScope?.kind === "owner" && previousScope.ownerUserId !== input.payload.ownerUserId)
    return yield* new WorkspaceNotFoundError({ message: "Image scope not found." });
  const runtimeFamily =
    recordedSpec.target.runtime.family === "auto"
      ? env.DEFAULT_RUNTIME_ADAPTER
      : recordedSpec.target.runtime.family;
  // The worker launches the recorded spec under the workspace's pinned policy ("Apply updated
  // policy" replaces it), so that effective spec is what the runtime table judges. Stored host
  // revocations need a proxy as well: only a proxy refuses a host. All before a launch is spent
  // or the old executor is stopped.
  const egress = yield* WorkspaceEgressRepo;
  const pinnedPolicy = yield* withInternalError(
    egress.getPolicy(workspace.id),
    "Failed to load the workspace's network policy.",
  );
  const launchedSpec = yield* withPinnedEgressPolicy(recordedSpec, pinnedPolicy).pipe(
    Effect.mapError(
      (error) =>
        new WorkspaceInternalServerError({
          message: toErrorMessage(error, "The workspace's stored network policy does not parse."),
        }),
    ),
  );
  yield* refuseUnsupportedRuntimeRequest(runtimeFamily, launchedSpec);
  const tombstones = yield* withInternalError(
    egress.tombstones(workspace.id),
    "Failed to load the workspace's revocations.",
  );
  const hostRefusal =
    tombstones.revokedHosts.length > 0
      ? hostRevocationRefusal(runtimeFamily, launchedSpec)
      : undefined;
  if (hostRefusal !== undefined) {
    return yield* new WorkspaceRuntimeRequirementUnsupportedError({
      message: `Workspace ${input.workspaceId} holds revoked hosts (${tombstones.revokedHosts.join(", ")}). ${hostRefusal}`,
      code: "runtime-requirement-unsupported",
    });
  }
  if (runtimeFamily === BOAT_RUNTIME_ID) yield* requireBoatConfigured;
  // A restart runs in the account the workspace was created in: one removed since is refused.
  yield* requireBoatAccount(recordedSpec, runtimeFamily);

  // The snapshot never carries the dotfiles archive payloads (`snapshotSpecOf`); the previous
  // build job does. Relaunch with them, so the restarted workspace applies the same dotfiles
  // and its image plan keeps the managers they need (tar, chezmoi, stow).
  const dotfilesArchives =
    recordedSpec.runtime.dotfilesArchives.length > 0
      ? recordedSpec.runtime.dotfilesArchives
      : yield* recordedDotfilesArchives(workspace.id, previousJob.requestPayload);
  const spec: NewWorkspace = {
    ...recordedSpec,
    runtime: { ...recordedSpec.runtime, dotfilesArchives },
  };
  // A relaunch mints credentials again from the recorded spec, so the recorded spec is checked
  // like a submitted one. A spec stored before refs were bound to their URL (CORE-05) may name a
  // destination the ref was never issued for; it is refused here, not relaunched.
  yield* validateClientSuppliedAuthRefs({ ownerUserId: input.payload.ownerUserId, spec }).pipe(
    Effect.catchTags({
      WorkspaceForbiddenError: (error) =>
        Effect.fail(
          new WorkspaceConflictError({
            message: `Workspace ${input.workspaceId} cannot be restarted from its recorded spec: ${error.message}`,
          }),
        ),
    }),
  );
  if (spec.sources.workspace.kind === "capture") {
    // The session credential was sealed for the launch and cleared once it settled; a relaunch
    // would boot with no channel credential. Replacement is a new workspace with a fresh token.
    return yield* new WorkspaceConflictError({
      message: `Workspace ${input.workspaceId} is capture-sourced and cannot be restarted in place: its session credential is not retained. Create a replacement workspace with a fresh captureToken.`,
    });
  }

  // Budgets last among the refusals, as in create. A restart brings a settled workspace back to life: it needs room and spends a launch.
  if (
    workspace.status !== "queued" &&
    workspace.status !== "running" &&
    workspace.status !== "ready"
  ) {
    yield* requireLiveWorkspaceRoom(input.payload.ownerUserId);
  }
  yield* spendOwnerLaunch(input.payload.ownerUserId);

  // The restart replaces an executor another trace launched: link to that launch.
  const previousInstance = yield* (yield* WorkspaceRuntimeInstanceRepo)
    .getRuntimeInstanceByRunId(previousRunId)
    .pipe(Effect.orElseSucceed(() => undefined));
  yield* linkToLaunch(previousInstance);

  // Stop the old runtime first (idempotent in the worker even if it already stopped/failed).
  const lifecyclePublisher = yield* WorkspaceLifecyclePublisherService;
  const requestTrace = yield* currentTraceCarrier;
  yield* lifecyclePublisher
    .publishStopRequested({
      workspaceId: workspace.id,
      runId: previousRunId,
      stopReason: "user",
      trace: requestTrace,
    })
    .pipe(
      Effect.mapError(
        (error) =>
          new WorkspaceBadGatewayError({
            message: toErrorMessage(error, "Failed to enqueue the workspace stop for restart."),
          }),
      ),
    );

  const runId = yield* randomId;
  const jobId = yield* randomId;
  // A fresh tag per rebuild: re-pushing the previous tag would make the prior attempt's recorded
  // `publishedReference` resolve to a different digest than its recorded `publishedDigest`,
  // quietly corrupting that run's audit trail. Restarts of restarts replace the suffix instead
  // of compounding it.
  const restartTag = `${previousJob.tag.replace(/-r-[0-9a-f]{8}$/, "")}-r-${runId.slice(0, 8)}`;
  // Restart resets the TTL clock like a fresh create (otherwise restarting an EXPIRED workspace
  // hands the reaper a runtime that is already past its expiry and it dies on the next tick).
  const ttlSeconds = env.SEALANT_WORKSPACE_DEFAULT_TTL_SECONDS;
  const restartedAt = yield* Clock.currentTimeMillis;
  const expiresAt = ttlSeconds === undefined ? null : new Date(restartedAt + ttlSeconds * 1000);

  const persistenceResult = yield* Effect.result(
    Effect.gen(function* () {
      const attempt = yield* workspaceAttempts.createQueuedAttempt({
        id: runId,
        ownerUserId: workspace.ownerUserId,
        ...(workspace.repositoryId === null ? {} : { repositoryId: workspace.repositoryId }),
        triggerType: "api",
        requestedByUserId: input.payload.ownerUserId,
      });

      yield* workspaces.linkWorkspaceAttempt({
        workspaceId: workspace.id,
        attemptId: attempt.id,
        relation: "rebuild",
      });

      yield* workspaceAttempts.setAttemptSnapshot({
        runId: attempt.id,
        specPayload: snapshotSpecOf(spec),
      });

      yield* workspaceBuildJobs.insertQueuedJob({
        id: jobId,
        runId: attempt.id,
        registryId: previousJob.registryId,
        imageScope,
        repository: previousJob.repository,
        tag: restartTag,
        requestPayload: spec,
      });

      yield* workspaces.setWorkspaceExpiry({ id: workspace.id, expiresAt });
      yield* workspaces.setWorkspaceStatus({ id: workspace.id, status: "queued" });
    }),
  );

  if (Result.isFailure(persistenceResult)) {
    return yield* failInternal("Failed to record the restart.", persistenceResult.failure);
  }

  const workspaceBuildJobPublisher = yield* WorkspaceBuildJobPublisherService;
  // The restart's stop half (above) and its new build share this request's trace.
  const buildTrace = yield* currentTraceCarrier;
  yield* workspaceBuildJobPublisher
    .publishRequested({ jobId, trace: buildTrace })
    .pipe(Effect.mapError((cause) => buildJobPublishError(cause)))
    .pipe(
      Effect.catch((error) =>
        Effect.gen(function* () {
          // The job, its attempt and the workspace fail together or not at all: one
          // transaction, its writes in order on its one connection.
          const transaction = yield* DatabaseTransaction;
          yield* transaction
            .run(
              Effect.all([
                workspaceBuildJobsWorkspaceBuildJobState.markJobFailed({
                  id: jobId,
                  errorCode: "queue_publish_failed",
                  errorMessage: toErrorMessage(error, "Failed to enqueue workspace build job."),
                }),
                workspaceAttempts.markAttemptFailed({ id: runId }),
                workspaces.setWorkspaceStatus({
                  id: workspace.id,
                  status: "failed",
                  ifLatestRunId: runId,
                  ifStatusIn: ["queued"],
                }),
              ]),
            )
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning(
                  `Workspace ${workspace.id} rollback writes failed after restart publish failure; state may be inconsistent.`,
                  cause,
                ),
              ),
            );

          return yield* new WorkspaceBadGatewayError({
            message: `Workspace ${workspace.id} restart was recorded but could not be queued.`,
          });
        }),
      ),
    );

  const response: RestartWorkspaceResponse = {
    workspaceId: workspace.id,
    runId,
    status: "queued",
  };
  return response;
});

/** Synchronous: set (ttlSeconds from now), clear (null), or trigger (omitted = now) the TTL. */
export const expireWorkspace = Effect.fn("sealant.workspace.expire")(function* (input: {
  readonly workspaceId: string;
  readonly payload: ExpireWorkspaceRequest;
}) {
  const workspace = yield* requireOwnedWorkspace(input.workspaceId, input.payload.ownerUserId);

  const ttlSeconds = input.payload.ttlSeconds;
  const now = yield* Clock.currentTimeMillis;
  const expiresAt =
    ttlSeconds === null ? null : new Date(ttlSeconds === undefined ? now : now + ttlSeconds * 1000);

  const workspaces = yield* WorkspaceRepo;
  yield* withInternalError(
    workspaces.setWorkspaceExpiry({ id: workspace.id, expiresAt }),
    "Failed to set the workspace expiry.",
  );

  const response: ExpireWorkspaceResponse = {
    workspaceId: workspace.id,
    expiresAt: expiresAt === null ? null : expiresAt.toISOString(),
  };
  return response;
});

/**
 * What a create would build, read before the create (Mend ADR 0016): the spec is planned exactly as
 * the build plans it, and the latest image published for that plan answers with its per-person
 * capability. The image's names are answered only to the owner who built it. The platform is the
 * worker's: its Docker daemon's, which is this machine's where they share a host, or what
 * SEALANT_WORKSPACE_IMAGE_PLATFORM pins for both.
 */
export const inspectWorkspaceImage = Effect.fn("sealant.workspace.inspect_image")(
  function* (input: { readonly payload: InspectWorkspaceImageRequest }) {
    const env = yield* ApiEnv;
    const body = input.payload;
    if (body.registryId !== env.REGISTRY_NAME) {
      return yield* new WorkspaceNotFoundError({ message: `Unknown registry: ${body.registryId}` });
    }
    const spec = yield* parseWorkspaceSpec(body.spec);
    const family =
      spec.target.runtime.family === "auto"
        ? env.DEFAULT_RUNTIME_ADAPTER
        : spec.target.runtime.family;
    const scope = yield* authorizeImageScope(body);
    const planned = yield* family === BOAT_RUNTIME_ID
      ? Effect.gen(function* () {
          const support = boatSupport(spec);
          if (!support.supported)
            return yield* new WorkspaceRuntimeRequirementUnsupportedError({
              message: support.message,
              code: support.reason,
            });
          const inspector = yield* Effect.serviceOption(BoatImageInspection);
          if (Option.isNone(inspector))
            return yield* new WorkspaceServiceUnavailableError({
              message: "Boat image inspection is not available on this deployment.",
            });
          return yield* inspector.value
            .plan(spec)
            .pipe(
              Effect.mapError((error) => new WorkspaceBadRequestError({ message: error.message })),
            );
        })
      : family === "microvm"
        ? Effect.tryPromise({
            try: async () => {
              const config = microvmImagePlanConfigFromEnv(env);
              const context = await loadMicrovmContextFiles();
              return planMicrovmWorkspaceImage(spec, {
                agentPort: config.agentPort,
                memoryMiB: config.memoryMiB,
                contextDigest: context.digest,
                images: bakedImagesFromEnv(env),
              });
            },
            catch: () =>
              new WorkspaceServiceUnavailableError({
                message: "MicroVM image planning is not available on this deployment.",
              }),
          })
        : Effect.try({
            try: () =>
              planWorkspaceImageBuild({
                blueprint: spec,
                platform: env.SEALANT_WORKSPACE_IMAGE_PLATFORM ?? processImagePlatform(),
                images: bakedImagesFromEnv(env),
              }),
            catch: (error) =>
              new WorkspaceBadRequestError({
                message: `The spec does not plan an image: ${error instanceof Error ? error.message : "unknown error"}`,
              }),
          });
    const job = yield* withInternalError(
      (yield* WorkspaceBuildJobRepo).getLatestSucceededJobByPlanHash({
        registryId: body.registryId,
        planHash: planned.planHash,
        ...(family === BOAT_RUNTIME_ID ? { imageScope: scope } : {}),
      }),
      "Failed to look up the image for the plan.",
    );
    const attempt =
      job?.runId === null || job?.runId === undefined
        ? undefined
        : yield* withInternalError(
            (yield* WorkspaceAttemptRepo).getAttemptById(job.runId),
            "Failed to load the build's launch.",
          );
    const context = personLayoutContext(env);
    const visible = family === BOAT_RUNTIME_ID || attempt?.ownerUserId === body.ownerUserId;
    const image = visible ? resolveWorkspacePublishedImage(job, context) : undefined;
    const publication = visible ? resolveWorkspacePublication(job) : undefined;
    return {
      planHash: planned.planHash,
      ...(publication === undefined ? {} : { publication }),
      ...(image === undefined || attempt?.ownerUserId !== body.ownerUserId
        ? {}
        : { publishedImage: image }),
      personLayout:
        image?.personLayout ??
        personLayoutCapability(
          visible ? job?.resultPayload?.metadata?.imageProbe : undefined,
          context,
        ),
    } satisfies InspectWorkspaceImageResponse;
  },
);
