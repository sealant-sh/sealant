/** Reading workspaces: lists, details, attempts, events, the SSH target, and renames and SSH users. */

import {
  WorkspaceConflictError,
  WorkspaceSshOwnerRefusedError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
  WorkspaceUnauthorizedError,
  WorkspaceSshKeyNoLongerRegisteredError,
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
  type WorkspaceCaptureDrain,
  type WorkspaceGatewayHeaders,
  type WorkspaceSshTarget,
} from "@sealant/api-contracts";
import {
  SshKeyRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  executorOriginFromStored,
  UserRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceCaptureDrain as WorkspaceCaptureDrainRecord,
} from "@sealant/db";
import { runtimeRestartsRetainedExecutors, resolveWorkspaceRuntime } from "@sealant/workspaces";
import { Effect } from "effect";

import { revealed } from "../../config/secrets.js";
import { ApiEnv } from "../../config/service.js";
import { resolveWorkspaceSshGatewayConfig } from "../../lib/workspace-ssh-gateway.js";
import { OWNER_REQUIRED_HINT, ownerScopeOf, scopeAdmits } from "../../services/owner-scope.js";
import { currentWorkspaceRuntime, currentWorkspaceRuntimes } from "./current-runtime.js";
import {
  type WorkspaceAttemptRecord,
  type WorkspaceEventDraft,
  executorIsRetained,
  gatewayTokenMatches,
  parseLimit,
  readGatewayToken,
  readPrincipalId,
  resolveStoredWorkspaceName,
  sanitizeWorkspaceName,
  withInternalError,
} from "./workspaces.shared.js";
import {
  mapWorkspaceAttemptSummary,
  mapWorkspaceDetails,
  mapWorkspaceSummary,
  toEventResponse,
} from "./workspaces.views.js";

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

export const ownerSshUser = (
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
