/** Creating a workspace: the request validated, its credentials resolved, its create reserved, then published. */

import {
  WorkspaceRuntimeRequirementUnsupportedError,
  WorkspaceBadGatewayError,
  isOciRepository,
  isOciTag,
  OCI_REPOSITORY_MESSAGE,
  WorkspaceBadRequestError,
  WorkspaceDockerServiceUnsupportedError,
  WorkspaceRuntimeEnvReferencesUnsupportedError,
  WorkspaceConflictError,
  WorkspaceNotFoundError,
  type CreateWorkspaceHeaders,
  type CreateWorkspaceRequest,
  type CreateWorkspaceResponse,
} from "@sealant/api-contracts";
import {
  ResourceDomainRepo,
  WorkspaceAttemptRepo,
  WorkspaceControlScopeTakenError,
  WorkspaceBuildJobRepo,
  WorkspaceCreateReservationRepo,
  WorkspaceEgressRepo,
  DatabaseTransaction,
  WorkspaceRepo,
  WorkspaceBuildJobStateRepo,
  WorkspaceForeignKeyViolationError,
  WorkspaceUniqueViolationError,
} from "@sealant/db";
import { currentTraceCarrier } from "@sealant/observability";
import {
  nativeImageScopeSchema,
  BOAT_RUNTIME_ID,
  type RuntimeAdapterId,
  type RuntimeRequest,
  runtimeRefusal,
  runtimeSupport,
} from "@sealant/validators";
import {
  UnknownWorkspacePackageError,
  unknownWorkspacePackageIds,
  UnsupportedWorkspacePackageError,
  unsupportedWorkspacePackages,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Result, Schema } from "effect";

import { ApiEnv } from "../../config/service.js";
import { requireBoatAccount, requireBoatConfigured } from "../../services/boat-availability.js";
import { WorkspaceBuildJobPublisherService } from "../../services/control-plane-capabilities/service.js";
import { requireLiveWorkspaceRoom, spendOwnerLaunch } from "../../services/owner-budgets.js";
import { runtimeInstall } from "../../services/runtime-support.js";
import { validateClientSuppliedAuthRefs } from "./client-authrefs.js";
import { ownerSshUser } from "./workspaces.reads.js";
import {
  type WorkspaceRecord,
  buildJobPublishError,
  failInternal,
  inferWorkspaceName,
  randomId,
  readIdempotencyKey,
  resolveStoredWorkspaceName,
  sanitizeWorkspaceName,
  toErrorMessage,
  withInternalError,
} from "./workspaces.shared.js";
import {
  type EditableSpec,
  brokeredSecretEnvCollision,
  packageTargetRefusal,
  parseRequestedPackageIds,
  parseWorkspaceSpec,
  resolveCaptureSecretEnv,
  resolveGitHubDotfilesSelection,
  resolveGitHubSourceSelection,
  resolveWorkspaceCredentialRefs,
  sealBrokeredSecretValues,
  sealSecretEnv,
  snapshotSpecOf,
  validateCaptureDestination,
  validateWorkspaceMounts,
} from "./workspaces.validation.js";
import {
  acceptedWorkspaceResponse,
  createCancelledError,
  findIdempotentWorkspace,
  maybeReturnExistingIdempotentWorkspace,
} from "./workspaces.views.js";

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
export const refuseUnsupportedRuntimeRequest = (
  runtime: RuntimeAdapterId,
  request: RuntimeRequest,
) =>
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

export const authorizeImageScope = (input: {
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
          const domains = yield* ResourceDomainRepo;
          return yield* domains.canUseImages(scope.domainId, input.ownerUserId);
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

    if (persistenceError instanceof WorkspaceForeignKeyViolationError) {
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

    if (idempotencyKey !== undefined && persistenceError instanceof WorkspaceUniqueViolationError) {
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

  yield* workspaceBuildJobPublisher.publishRequested({ jobId, trace: requestTrace }).pipe(
    Effect.mapError((cause) => buildJobPublishError(cause)),
    // Whatever ends the publish without it, a failure, a defect or an interruption, marks the
    // workspace failed, so none is left `queued` for a job no queue holds.
    Effect.onError((cause) =>
      Effect.gen(function* () {
        // The job, its attempt and the workspace fail together or not at all: one
        // transaction, its writes in order on its one connection.
        yield* transaction
          .run(
            Effect.all([
              jobStates.markJobFailed({
                id: jobId,
                errorCode: "queue_publish_failed",
                errorMessage: toErrorMessage(
                  Cause.squash(cause),
                  "Failed to enqueue workspace build job.",
                ),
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
            Effect.catch((failure) =>
              Effect.logWarning(
                `Workspace ${workspaceId} rollback writes failed after queue publish failure; state may be inconsistent.`,
                Cause.fail(failure),
              ),
            ),
          );
      }),
    ),
    Effect.catch(() =>
      Effect.fail(
        new WorkspaceBadGatewayError({
          message: `Workspace ${workspaceId} was recorded but could not be queued.`,
        }),
      ),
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
