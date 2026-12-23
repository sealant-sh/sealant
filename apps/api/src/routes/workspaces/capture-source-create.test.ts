import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, it } from "@effect/vitest";
import {
  WorkspaceRuntimeEnvReferencesUnsupportedError,
  WorkspaceRuntimeRequirementUnsupportedError,
  WorkspaceSshOwnerRefusedError,
  type CreateWorkspaceRequest,
} from "@sealant/api-contracts";
import { CredentialCipher, CredentialCipherLayer } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  DatabaseTransaction,
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  type PersonBinding,
  ProfileRepo,
  ResourceDomainRepo,
  SealantDB,
  user,
  UserRepo,
  type Workspace,
  type WorkspaceAttempt,
  WorkspaceAttemptRepo,
  type WorkspaceAttemptRepoService,
  type WorkspaceAttemptSnapshot,
  type WorkspaceBuildJob,
  WorkspaceBuildJobRepo,
  type WorkspaceBuildJobRepoService,
  WorkspaceCaptureDrainRepo,
  WorkspaceControlScopeTakenError,
  type WorkspaceCreateReservation,
  WorkspaceCreateReservationRepo,
  WorkspaceEgressRepo,
  WorkspaceRepo,
  type WorkspaceRepoService,
  WorkspaceUniqueViolationError,
  type WorkspaceRuntimeInstance,
  WorkspaceRuntimeInstanceRepo,
  BoatInstallRepo,
  BoatAccountRepo,
  BoatAccountRemovalRepo,
  BoatWalletRepo,
  BoatObjectWalletRepo,
  ConnectedAccountSyncRepo,
  ConnectedAccountBindingRepo,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureDeletionRepo,
  WorkspaceCaptureRecoveryRepo,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  ResourceDomainRepoLayer,
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { buildJobRow } from "@sealant/db/testing/rows";
import {
  seedImageScope,
  revokeImageScope,
  setImageScopeState,
} from "@sealant/db/testing/workspace-publications";
import { GitHubSourceIntegrationService } from "@sealant/source-integrations";
import {
  parseWorkspaceBlueprint,
  runtimeAdapterIds,
  runtimeSupport,
  type NativePublicationKey,
  type NewWorkspace,
  type RuntimeAdapterId,
  type RuntimeSupport,
} from "@sealant/validators";
import {
  createPackageStandardizer,
  NodePairingService,
  planWorkspaceImageBuild,
  type PackageStandardizer,
} from "@sealant/workspaces";
import { Cause, Effect, Exit, Layer, Result, Schema } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import { BoatConfigured } from "../../services/boat-availability.js";
import {
  PackageStandardizerService,
  WorkspaceBuildJobPublisherService,
} from "../../services/control-plane-capabilities/service.js";
import { listWorkspaceRuntimes, runtimeInstall } from "../../services/runtime-support.js";
import { CurrentPrincipal, type RequestPrincipal } from "../../services/service-principals.js";
import { cancelWorkspaceCreate, createWorkspace, getWorkspaceCreate } from "./workspaces.module.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const now = new Date("2026-09-16T12:00:00.000Z");

type CaptureMounts = ReadonlyArray<{
  readonly hostPath: string;
  readonly mountPath: string;
  readonly bindable?: boolean;
}>;

/** A capture source's spec, as a create sends it. */
const captureSpec = (
  harnessHome: string,
  mounts: CaptureMounts = [],
  workingDirectory?: string,
) => ({
  sources: {
    workspace: {
      kind: "capture",
      endpoint: "https://mend.example.com/session/s1",
      worktreeId: "wt_1",
      harnessHome,
    },
    ...(mounts.length === 0 ? {} : { mounts }),
  },
  harness: { id: "claude-code" },
  ...(workingDirectory === undefined ? {} : { runtime: { workingDirectory } }),
});

const capturePayload = (
  harnessHome: string,
  mounts: CaptureMounts = [],
  workingDirectory?: string,
): CreateWorkspaceRequest => ({
  ownerUserId: "usr_capture",
  registryId: "default",
  repository: "capture-session",
  tag: "capture",
  captureToken: "channel_secret",
  secretEnv: { MEND_SESSION_TOKEN: "mend_secret" },
  spec: captureSpec(harnessHome, mounts, workingDirectory),
});

interface RecordingState {
  snapshot?: NewWorkspace;
  imageScope?: NativePublicationKey["scope"] | undefined;
  scopeAllowed?: boolean;
  scopeChecks?: number;
  job?: NewWorkspace;
  sealedPlaintext?: string;
  publishedJobId?: string;
  /** The owner's workspace an earlier create with the key made (found by key). */
  existingByKey?: Workspace;
  /** The first lookup misses and the insert loses a race on the owner/key unique index. */
  raceOnCreate?: boolean;
  /** Keys the workspace rows were written with. */
  createdKeys?: Array<string | undefined>;
  /** The owner's person binding (`POST /v1/users/:id/person`); none unless said. */
  binding?: PersonBinding;
  /** SSH users the workspace rows were written with. */
  createdSshUsers?: Array<string | undefined>;
  runtime?: WorkspaceRuntimeInstance;
  /** The launch job of the existing workspace's latest run; absent = none (a half-made create). */
  existingJobStatus?: "queued" | "running" | "succeeded" | "failed";
  /** The create reservations, by `owner/key`. */
  reservations?: Map<string, WorkspaceCreateReservation>;
  /** Attempts written (with their launch ids and control scopes). */
  attempts?: Array<{ id: string; launchId: string | undefined; controlScope?: string | undefined }>;
  /** Control scopes another executor already holds. */
  takenControlScopes?: ReadonlySet<string>;
  /** Workspace statuses set. */
  statuses?: Array<{ id: string; status: string }>;
  /** Runs as the launch job is written (to interleave a cancel with a create). */
  onInsertJob?: () => void;
  /** How the queue publish ends: `die` is a defect in the publisher. Absent = it succeeds. */
  publish?: "die";
  /** Jobs and attempts marked failed. */
  failed?: string[];
}

const reservationKey = (input: { ownerUserId: string; idempotencyKey: string }) =>
  `${input.ownerUserId}/${input.idempotencyKey}`;

/** An in-memory create reservation record with the database's transitions. */
const reservationRepo = (state: RecordingState) => {
  const rows = (state.reservations ??= new Map());
  const fresh = (
    input: { ownerUserId: string; idempotencyKey: string; launchId?: string },
    reservationState: WorkspaceCreateReservation["state"],
  ): WorkspaceCreateReservation => ({
    ownerUserId: input.ownerUserId,
    idempotencyKey: input.idempotencyKey,
    state: reservationState,
    workspaceId: null,
    launchId: input.launchId ?? null,
    cancelledAt: reservationState === "cancelled" ? now : null,
    createdAt: now,
    updatedAt: now,
  });
  return {
    reserve: (input: { ownerUserId: string; idempotencyKey: string; launchId?: string }) =>
      Effect.sync(() => {
        const existing = rows.get(reservationKey(input));
        if (existing !== undefined) return existing;
        const row = fresh(input, "pending");
        rows.set(reservationKey(input), row);
        return row;
      }),
    markCreated: (input: { ownerUserId: string; idempotencyKey: string; workspaceId: string }) =>
      Effect.sync(() => {
        const existing = rows.get(reservationKey(input));
        if (existing?.state !== "pending") return false;
        rows.set(reservationKey(input), {
          ...existing,
          state: "created",
          workspaceId: input.workspaceId,
        });
        return true;
      }),
    cancel: (input: { ownerUserId: string; idempotencyKey: string }) =>
      Effect.sync(() => {
        const existing = rows.get(reservationKey(input));
        if (existing === undefined || existing.state === "pending") {
          const row = { ...(existing ?? fresh(input, "cancelled")), state: "cancelled" as const };
          rows.set(reservationKey(input), row);
          return row;
        }
        return existing;
      }),
    get: (input: { ownerUserId: string; idempotencyKey: string }) =>
      Effect.sync(() => rows.get(reservationKey(input))),
  };
};

const makeRecordingLayer = (
  state: RecordingState,
  packageStandardizer: PackageStandardizer = { resolvePackage: () => Effect.die("unused") },
) => {
  let lookups = 0;
  const workspaceRepo: WorkspaceRepoService = {
    createWorkspace: (input) =>
      state.raceOnCreate === true
        ? Effect.fail(
            // What the live repo fails with when Postgres refuses the insert (SQLSTATE 23505).
            new WorkspaceUniqueViolationError({
              message: "Another workspace of this owner holds the same key.",
            }),
          )
        : Effect.sync(() => {
            (state.createdKeys ??= []).push(input.idempotencyKey);
            (state.createdSshUsers ??= []).push(input.sshUser);
          }).pipe(
            Effect.andThen(
              Effect.succeed<Workspace>({
                id: input.id,
                name: input.name,
                ownerUserId: input.ownerUserId,
                repositoryId: input.repositoryId ?? null,
                repositoryProfileRevisionId: input.repositoryProfileRevisionId ?? null,
                profileRevisionId: input.profileRevisionId ?? null,
                requestedByUserId: input.requestedByUserId ?? null,
                status: input.status ?? "queued",
                latestRunId: null,
                expiresAt: input.expiresAt ?? null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                binds: [],
                idempotencyKey: input.idempotencyKey ?? null,
                sshUser: input.sshUser ?? null,
              }),
            ),
          ),
    getWorkspaceByIdempotencyKey: (input) =>
      Effect.sync(() => {
        lookups += 1;
        const existing = state.existingByKey;
        // A racing create: the first lookup misses, the one after the refused insert finds it.
        if (state.raceOnCreate === true && lookups === 1) return undefined;
        return existing !== undefined &&
          existing.ownerUserId === input.ownerUserId &&
          existing.idempotencyKey === input.idempotencyKey
          ? existing
          : undefined;
      }),
    getWorkspaceByAttemptId: () => Effect.die("unused"),
    getWorkspaceById: () => Effect.die("unused"),
    linkWorkspaceAttempt: (input) =>
      Effect.succeed({
        workspaceId: input.workspaceId,
        runId: input.attemptId,
        relation: input.relation ?? "launch",
        linkedAt: input.linkedAt ?? now,
      }),
    // The live-workspace budget counts the owner's workspaces before anything is created.
    listWorkspaces: () => Effect.succeed([]),
    listWorkspaceAttemptLinks: () => Effect.die("unused"),
    setWorkspaceName: () => Effect.die("unused"),
    setWorkspaceSshUser: () => Effect.die("unused"),
    setWorkspaceBinds: () => Effect.die("unused"),
    setWorkspaceExpiry: () => Effect.die("unused"),
    setWorkspaceStatus: (input) =>
      Effect.sync(() => {
        (state.statuses ??= []).push({ id: input.id, status: input.status });
        return null;
      }),
  };

  const attemptRepo: WorkspaceAttemptRepoService = {
    createQueuedAttempt: (input) =>
      (input.controlScope !== undefined &&
      state.takenControlScopes?.has(input.controlScope) === true
        ? Effect.fail(new WorkspaceControlScopeTakenError({ controlScope: input.controlScope }))
        : Effect.void
      )
        .pipe(
          Effect.andThen(
            Effect.sync(() => {
              (state.attempts ??= []).push({
                id: input.id,
                launchId: input.launchId,
                controlScope: input.controlScope,
              });
            }),
          ),
        )
        .pipe(
          Effect.andThen(
            Effect.succeed<WorkspaceAttempt>({
              id: input.id,
              ownerUserId: input.ownerUserId,
              repositoryId: input.repositoryId ?? null,
              repositoryProfileRevisionId: input.repositoryProfileRevisionId ?? null,
              profileRevisionId: input.profileRevisionId ?? null,
              status: "queued",
              triggerType: input.triggerType ?? "manual",
              triggerRef: input.triggerRef ?? null,
              requestedByUserId: input.requestedByUserId ?? null,
              retryOfRunId: input.retryOfRunId ?? null,
              cancelReason: null,
              queuedAt: input.queuedAt ?? now,
              startedAt: null,
              finishedAt: null,
              durationMs: null,
              launchId: input.launchId ?? null,
              controlScope: input.controlScope ?? null,
              createdAt: now,
              updatedAt: now,
            }),
          ),
        ),
    getAttemptById: () => Effect.succeed(undefined),
    getAttemptSnapshotByRunId: () => Effect.die("unused"),
    setAttemptSnapshot: (input) => {
      state.snapshot = input.specPayload;
      return Effect.succeed<WorkspaceAttemptSnapshot>({
        runId: input.runId,
        userSpecPayload: input.specPayload,
        resolvedSpecPayload: input.specPayload,
        blueprintPayload: input.specPayload,
        profileConfigSnapshot: input.profileConfigSnapshot ?? null,
        repositoryProfileConfigSnapshot: input.repositoryProfileConfigSnapshot ?? null,
        createdAt: now,
      });
    },
    markAttemptRunning: () => Effect.die("unused"),
    markAttemptSucceeded: () => Effect.die("unused"),
    markAttemptFailed: (input) =>
      Effect.sync(() => {
        (state.failed ??= []).push(`attempt:${input.id}`);
        return null;
      }),
    markAttemptCancelled: () => Effect.die("unused"),
    listAttempts: () => Effect.die("unused"),
  };

  const buildJobRepo: WorkspaceBuildJobRepoService & WorkspaceBuildJobStateRepoService = {
    insertQueuedJob: (input) => {
      state.imageScope = input.imageScope;
      state.job = input.requestPayload;
      state.onInsertJob?.();
      return Effect.succeed<WorkspaceBuildJob>({
        id: input.id,
        runId: input.runId ?? null,
        imageScope: null,
        publication: null,
        publicationId: null,
        status: "queued",
        registryId: input.registryId,
        repository: input.repository,
        tag: input.tag,
        requestPayload: input.requestPayload,
        secretEnvSealed: input.secretEnvSealed ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        attemptCount: 0,
        maxAttempts: input.maxAttempts ?? 3,
        availableAt: input.availableAt ?? now,
        claimedAt: null,
        leaseExpiresAt: null,
        workerId: null,
        startedAt: null,
        finishedAt: null,
        builderId: null,
        resultPayload: null,
        progress: null,
        publishedReference: null,
        publishedDigestReference: null,
        publishedDigest: null,
        errorCode: null,
        errorMessage: null,
        createdAt: now,
        updatedAt: now,
      });
    },
    getJobById: () => Effect.die("unused"),
    getJobByIdempotencyKey: () => Effect.succeed(undefined),
    // The existing workspace's launch job, when the test gives it one.
    getLatestJobByRunId: (runId) =>
      Effect.succeed(
        state.existingJobStatus !== undefined && state.existingByKey?.latestRunId === runId
          ? buildJobRow({
              id: "job_first",
              runId,
              status: state.existingJobStatus,
              registryId: "local",
              repository: "sealant/workspaces/capture",
              tag: "session",
              imageScope: null,
              publication: null,
              publicationId: null,
              publishedReference: null,
              publishedDigestReference: null,
              publishedDigest: null,
            })
          : undefined,
      ),
    getLatestSucceededJobByPlanHash: () => Effect.die("unused"),
    listLatestJobsByRunIds: () => Effect.die("unused"),
    listJobsByStatus: () => Effect.die("unused"),
    listRecoverableJobs: () => Effect.die("unused"),
    failExhaustedJobs: () => Effect.die("unused"),
    claimNextQueuedJob: () => Effect.die("unused"),
    claimJobById: () => Effect.die("unused"),
    markJobRunning: () => Effect.die("unused"),
    markJobSucceeded: () => Effect.die("unused"),
    recordJobProgress: () => Effect.die("unused"),
    cancelUnbuiltJob: () => Effect.die("unused"),
    markJobFailed: (input) =>
      Effect.sync(() => {
        (state.failed ??= []).push(`job:${input.errorCode ?? ""}`);
        return null;
      }),
    clearSecretEnv: () => Effect.die("unused"),
    listPublishedImages: () => Effect.die("unused"),
  };

  return Layer.mergeAll(
    testApiEnv(),
    Layer.mergeAll(
      Layer.mock(ConnectedAccountRepo, {}),
      Layer.mock(ConnectedAccountSyncRepo, {}),
      Layer.mock(ConnectedAccountBindingRepo, {}),
    ),
    // No spec here names a Boat account. A worker launches Boat, with the install's own key and
    // the resource gateway, wherever the API is configured for it.
    Layer.mergeAll(
      Layer.mock(BoatAccountRepo, {}),
      Layer.mock(BoatAccountRemovalRepo, {}),
      Layer.mock(BoatWalletRepo, {}),
      Layer.mock(BoatObjectWalletRepo, {}),
      Layer.mock(BoatInstallRepo, {
        launchReports: () =>
          Effect.succeed([
            {
              worker: "worker-test",
              launches: true,
              defaultAccount: true,
              resourceGateway: true,
              observedAt: new Date(),
            },
          ]),
      }),
    ),
    Layer.mock(GitHubInstallationRepo, {}),
    Layer.mock(GitHubInstallationRepositoryCacheRepo, {}),
    Layer.mock(GitHubSourceIntegrationService, {
      isConfigured: () => false,
      isWebhookVerificationConfigured: () => false,
      verifyWebhookSignature: () => false,
    }),
    Layer.mock(ProfileRepo, {}),
    Layer.succeed(WorkspaceRepo, workspaceRepo),
    Layer.succeed(UserRepo, {
      hasAnySignInAccounts: () => Effect.die("unused"),
      ensureUser: () => Effect.die("unused"),
      getUserById: () => Effect.die("unused"),
      bindPerson: () => Effect.die("unused"),
      getPersonBinding: () => Effect.succeed<PersonBinding | undefined>(state.binding),
    }),
    Layer.succeed(WorkspaceAttemptRepo, attemptRepo),
    Layer.succeed(WorkspaceBuildJobRepo, buildJobRepo),
    Layer.succeed(WorkspaceBuildJobStateRepo, buildJobRepo),
    // No capture drain is recorded: nothing is retained.
    Layer.mergeAll(
      Layer.mock(WorkspaceCaptureDrainRepo, { getByRunId: () => Effect.succeed(undefined) }),
      Layer.mock(WorkspaceCaptureObservationRepo, {}),
      Layer.mock(WorkspaceCaptureDeletionRepo, {}),
      Layer.mock(WorkspaceCaptureRecoveryRepo, {}),
    ),
    // No spec here has a network policy or brokered secrets: nothing is stored for egress.
    Layer.mock(WorkspaceEgressRepo, {}),
    Layer.mergeAll(
      Layer.mock(WorkspaceRuntimeInstanceRepo, {
        getRuntimeInstanceByRunId: () => Effect.succeed(state.runtime),
      }),
      Layer.mock(WorkspaceRuntimeLaunchRepo, {}),
      Layer.mock(WorkspaceRuntimeRemainsRepo, {}),
    ),
    Layer.succeed(WorkspaceCreateReservationRepo, reservationRepo(state)),
    Layer.mock(ResourceDomainRepo, {
      canUseImages: () =>
        Effect.sync(() => {
          state.scopeChecks = (state.scopeChecks ?? 0) + 1;
          return state.scopeAllowed === true;
        }),
    }),
    // The unit tests see the writes as they are made; rollback is proven against Postgres.
    Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
    Layer.succeed(PackageStandardizerService, packageStandardizer),
    Layer.succeed(CredentialCipher, {
      encrypt: (plaintext) => {
        state.sealedPlaintext = plaintext;
        return Effect.succeed({ sealed: "sealed:capture", keyId: "k1" });
      },
      decrypt: () => Effect.die("unused"),
    }),
    Layer.succeed(WorkspaceBuildJobPublisherService, {
      publishRequested: ({ jobId }) => {
        if (state.publish === "die") return Effect.die(new Error("publisher bug"));
        state.publishedJobId = jobId;
        return Effect.void;
      },
    }),
  );
};

describe("createWorkspace capture harness home", () => {
  it.effect("persists the harness root while sealing tokens outside both blueprint copies", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const response = yield* createWorkspace({
          payload: capturePayload("/workspace/harness-home"),
          headers: {},
        });

        expect(response.status).toBe("queued");
        expect(state.snapshot?.sources.workspace).toMatchObject({
          kind: "capture",
          harnessHome: "/workspace/harness-home",
        });
        expect(state.job?.sources.workspace).toMatchObject({
          kind: "capture",
          harnessHome: "/workspace/harness-home",
        });
        expect(JSON.stringify(state.snapshot)).not.toContain("channel_secret");
        expect(JSON.stringify(state.job)).not.toContain("channel_secret");
        expect(JSON.parse(state.sealedPlaintext ?? "{}")).toEqual({
          MEND_SESSION_TOKEN: "mend_secret",
          SEALANT_CAPTURE_TOKEN: "channel_secret",
        });
        expect(state.publishedJobId).toBeDefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );

  it.effect.each([
    ["/workspace/repo/harness-home", "overlaps the working directory"],
    ["/run/sealant/harness-home", "overlaps the daemon control dir"],
  ] as const)("rejects unsafe harness root %s before persistence", ([harnessHome, message]) =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const result = yield* Effect.result(
          createWorkspace({ payload: capturePayload(harnessHome), headers: {} }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain(message);
        }
        expect(state.snapshot).toBeUndefined();
        expect(state.job).toBeUndefined();
        expect(state.sealedPlaintext).toBeUndefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );

  it.effect.each(["/workspace/./repo", "/workspace/repo/", "/workspace/tmp/../repo"])(
    "rejects a harness root inside aliased working directory %s",
    (workingDirectory) =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        yield* Effect.gen(function* () {
          const result = yield* Effect.result(
            createWorkspace({
              payload: capturePayload("/workspace/repo/state", [], workingDirectory),
              headers: {},
            }),
          );
          expect(Result.isFailure(result)).toBe(true);
          if (Result.isFailure(result)) {
            expect(result.failure.message).toContain("overlaps the working directory");
          }
          expect(state.snapshot).toBeUndefined();
          expect(state.job).toBeUndefined();
        }).pipe(Effect.provide(makeRecordingLayer(state)));
      }),
  );

  it.effect("rejects overlap with an extra mount target before checking host allowlists", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const result = yield* Effect.result(
          createWorkspace({
            payload: capturePayload("/workspace/harness-home", [
              { hostPath: "/srv/store/harness", mountPath: "/workspace/harness-home/cache" },
            ]),
            headers: {},
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain("overlaps an extra mount target");
        }
        expect(state.job).toBeUndefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );

  it.effect("rejects overlap with a bindable mount's hidden target before persistence", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const result = yield* Effect.result(
          createWorkspace({
            payload: capturePayload("/workspace/.roots/workspace__cache", [
              {
                hostPath: "/srv/store/harness",
                mountPath: "/workspace/cache",
                bindable: true,
              },
            ]),
            headers: {},
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain(
            "overlaps an extra mount target (/workspace/.roots/workspace__cache)",
          );
        }
        expect(state.snapshot).toBeUndefined();
        expect(state.job).toBeUndefined();
        expect(state.sealedPlaintext).toBeUndefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );
});

describe("createWorkspace package ids", () => {
  const payloadWithPackages = (
    family: "arch" | "fedora" | "nix" | "ubuntu",
    ids: readonly string[],
  ): CreateWorkspaceRequest => ({
    ...capturePayload("/workspace/harness-home"),
    spec: {
      sources: {
        workspace: {
          kind: "capture",
          endpoint: "https://mend.example.com/session/s1",
          worktreeId: "wt_1",
          harnessHome: "/workspace/harness-home",
        },
      },
      harness: { id: "claude-code" },
      target: { os: { family, mode: "require" } },
      tooling: { packages: ids.map((id) => ({ id })) },
    },
  });

  // The standardizer the API runs, offline: had the create path asked it, it would answer from its
  // own map (`python` is `python3` on nix) as it did on alpha.
  const standardizer = createPackageStandardizer({
    repologyClient: {
      getProject: () => Promise.reject(new Error("no network in this test")),
      searchProjects: () => Promise.reject(new Error("no network in this test")),
    },
  });

  // Alpha, 2026-09-25: the create path rewrote `python` to `python3` and `github-cli` to `gh`, and
  // the image planner, which knows catalog ids only, refused both on nix, Fedora and Ubuntu.
  it.effect.each(["nix", "fedora", "ubuntu", "arch"] as const)(
    "keeps catalog ids in the stored spec on %s, and the stored spec plans",
    (family) =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        yield* Effect.gen(function* () {
          yield* createWorkspace({
            payload: payloadWithPackages(family, ["python", "github-cli"]),
            headers: {},
          });
          expect(state.snapshot?.tooling.packages).toEqual([
            { id: "python" },
            { id: "github-cli" },
          ]);
          expect(state.job?.tooling.packages).toEqual([{ id: "python" }, { id: "github-cli" }]);
          if (state.job === undefined) throw new Error("no job was queued");
          const { containerfile } = planWorkspaceImageBuild({
            platform: "linux/amd64",
            blueprint: state.job,
          });
          expect(containerfile).toMatch(family === "arch" ? /\bgithub-cli\b/ : /\bgh\b/);
        }).pipe(Effect.provide(makeRecordingLayer(state, standardizer)));
      }),
  );

  it.effect("refuses an id the catalog does not know, naming it, before anything is stored", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const result = yield* Effect.result(
          createWorkspace({ payload: payloadWithPackages("nix", ["python3"]), headers: {} }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain("Unknown workspace package 'python3'");
        }
        expect(state.job).toBeUndefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );

  it.effect("refuses an id the family installs but cannot run, with the catalog's reason", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* Effect.gen(function* () {
        const result = yield* Effect.result(
          createWorkspace({ payload: payloadWithPackages("fedora", ["ffmpeg"]), headers: {} }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain(
            "Workspace package 'ffmpeg' is not available on fedora: Fedora 41's ffmpeg-free has XCB x11grab but no libx264 encoder. Arch, Ubuntu and nix install both.",
          );
        }
        expect(state.snapshot).toBeUndefined();
        expect(state.job).toBeUndefined();
      }).pipe(Effect.provide(makeRecordingLayer(state)));
    }),
  );

  it.effect("accepts Ubuntu chromium and plans its pinned release on amd64", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      yield* createWorkspace({
        payload: payloadWithPackages("ubuntu", ["chromium"]),
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(state.snapshot?.tooling.packages).toEqual([{ id: "chromium" }]);
      expect(state.job?.tooling.packages).toEqual([{ id: "chromium" }]);
      if (state.job === undefined) throw new Error("no job was queued");
      const { containerfile } = planWorkspaceImageBuild({
        platform: "linux/amd64",
        blueprint: state.job,
      });
      expect(containerfile).toContain(
        "chromium-browser-snapshots/Linux_x64/1735811/chrome-linux.zip",
      );
      expect(containerfile).toContain("ln -sf /opt/chromium/chrome /usr/local/bin/chromium");
    }),
  );
});

describe("createWorkspace · idempotency key", () => {
  const existing = (): Workspace => ({
    id: "ws_first",
    name: "capture-session",
    ownerUserId: "usr_capture",
    repositoryId: null,
    repositoryProfileRevisionId: null,
    profileRevisionId: null,
    requestedByUserId: "usr_capture",
    status: "queued",
    latestRunId: "run_first",
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    binds: [],
    idempotencyKey: "mend-exec-7",
    sshUser: null,
  });
  const runtime = (): WorkspaceRuntimeInstance => ({
    imageScope: null,
    publication: null,
    publicationId: null,
    runId: "run_first",
    status: "ready",
    adapter: "docker",
    resourceId: "container-first",
    reference: "sealant-run_first",
    endpoint: null,
    errorCode: null,
    errorMessage: null,
    stopReason: null,
    launchCredentialInjections: null,
    launchedAt: now,
    finishedAt: null,
    runtimeDeadlineAt: null,
    launchOwner: null,
    launchLeaseExpiresAt: null,
    daemonImage: null,
    daemonRecoveryBoot: null,
    hostVmDataDiskPath: null,
    hostVmBaseImageDigest: null,
    captureClaimedAt: null,
    hostVmRunnerEgress: null,
    controlScope: null,
    launchTraceparent: null,
    launchTracestate: null,
    removedAt: null,
    sourceKind: "capture",
    createdAt: now,
    updatedAt: now,
  });

  it.effect("stores the key on the new workspace and answers with the run it started", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      const response = yield* createWorkspace({
        payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "mend-exec-7" },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(state.createdKeys).toEqual(["mend-exec-7"]);
      expect(response.runId).toBeTypeOf("string");
      expect(response.replayed).toBeUndefined();
    }),
  );

  it.effect(
    "returns the workspace an earlier create with the same key made, with its executor, and creates nothing",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {
          existingByKey: existing(),
          runtime: runtime(),
          existingJobStatus: "succeeded",
        };
        const response = yield* createWorkspace({
          payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "mend-exec-7" },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state)));
        expect(response).toMatchObject({
          workspaceId: "ws_first",
          replayed: true,
          runId: "run_first",
          runtime: { adapter: "docker", resourceId: "container-first", runId: "run_first" },
        });
        expect(state.createdKeys).toBeUndefined();
        expect(state.publishedJobId).toBeUndefined();
        expect(state.sealedPlaintext).toBeUndefined();
      }),
  );

  it.effect(
    "replays before changed membership and unsupported current Boat settings without writes",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {
          existingByKey: existing(),
          existingJobStatus: "queued",
          scopeAllowed: false,
        };
        const response = yield* createWorkspace({
          payload: {
            ...capturePayload("/workspace/harness-home"),
            idempotencyKey: "mend-exec-7",
            imageScopeId: "rdm:00000000-0000-4000-8000-000000000001",
            spec: {
              harness: { id: "opencode" },
              target: { os: { family: "arch" }, runtime: { family: "boat", mode: "require" } },
            },
          },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state)));
        expect(response.replayed).toBe(true);
        expect(state.scopeChecks).toBeUndefined();
        expect(state.reservations?.size).toBe(0);
        expect(state.createdKeys).toBeUndefined();
        expect(state.attempts).toBeUndefined();
        expect(state.job).toBeUndefined();
        expect(state.publishedJobId).toBeUndefined();
      }),
  );

  it.effect("never returns another owner's workspace for the same key", () =>
    Effect.gen(function* () {
      const state: RecordingState = {
        existingByKey: { ...existing(), ownerUserId: "someone_else" },
      };
      const response = yield* createWorkspace({
        payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "mend-exec-7" },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(response.workspaceId).not.toBe("ws_first");
      expect(state.createdKeys).toEqual(["mend-exec-7"]);
    }),
  );

  it.effect(
    "answers a create that lost the race on the owner/key index with the winner's workspace",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {
          existingByKey: existing(),
          raceOnCreate: true,
          existingJobStatus: "succeeded",
        };
        const response = yield* createWorkspace({
          payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "mend-exec-7" },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state)));
        expect(response).toMatchObject({ workspaceId: "ws_first", replayed: true });
        expect(state.publishedJobId).toBeUndefined();
      }),
  );
});

describe("createWorkspace · a create that never finished (review 3 #19)", () => {
  const partial = (): Workspace => ({
    id: "ws_partial",
    name: "capture-session",
    ownerUserId: "usr_capture",
    repositoryId: null,
    repositoryProfileRevisionId: null,
    profileRevisionId: null,
    requestedByUserId: "usr_capture",
    status: "queued",
    latestRunId: null,
    expiresAt: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    binds: [],
    idempotencyKey: "key_partial",
    sshUser: null,
  });

  it.effect("finishes a half-made workspace its repeat finds instead of replaying it forever", () =>
    Effect.gen(function* () {
      // Review 3 #19: the workspace row committed alone (the attempt, link, snapshot and job were
      // separate writes); every repeat answered `replayed` with no run and no job, so the workspace
      // could never launch.
      const state: RecordingState = { existingByKey: partial() };
      const answer = yield* createWorkspace({
        payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "key_partial" },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(answer.workspaceId).toBe("ws_partial");
      expect(answer.replayed).toBeUndefined();
      expect(answer.runId).toBeTypeOf("string");
      expect(state.createdKeys).toBeUndefined(); // the existing workspace, not a second one
      expect(state.job).toBeDefined();
      expect(state.publishedJobId).toBeTypeOf("string");
      expect(state.statuses).toEqual([{ id: "ws_partial", status: "queued" }]);
      expect(state.reservations?.get("usr_capture/key_partial")).toMatchObject({
        state: "created",
        workspaceId: "ws_partial",
      });
    }),
  );

  it.effect("marks the workspace failed when the queue publish dies, not left queued", () =>
    Effect.gen(function* () {
      const state: RecordingState = { publish: "die" };
      const exit = yield* createWorkspace({
        payload: capturePayload("/workspace/harness-home"),
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)), Effect.exit);
      // The defect is not answered as a gateway error: it fails the request.
      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(state.publishedJobId).toBeUndefined();
      expect(state.failed).toEqual([
        "job:queue_publish_failed",
        expect.stringMatching(/^attempt:/),
      ]);
      expect(state.statuses?.at(-1)?.status).toBe("failed");
    }),
  );

  it.effect("replays a committed queued create without publishing or writing", () =>
    Effect.gen(function* () {
      // The process died between the commit and the queue publish: only a repeat moves it.
      const state: RecordingState = {
        existingByKey: { ...partial(), latestRunId: "run_first" },
        existingJobStatus: "queued",
      };
      const answer = yield* createWorkspace({
        payload: { ...capturePayload("/workspace/harness-home"), idempotencyKey: "key_partial" },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(answer).toMatchObject({ workspaceId: "ws_partial", replayed: true });
      expect(state.publishedJobId).toBeUndefined();
      expect(state.job).toBeUndefined();
    }),
  );
});

describe("createWorkspace · cancelling a create by its key (review 3 #21)", () => {
  const payload = { ...capturePayload("/workspace/harness-home"), idempotencyKey: "key_lost" };
  const lookup = (state: RecordingState) =>
    getWorkspaceCreate({ idempotencyKey: "key_lost", ownerUserId: "usr_capture" }).pipe(
      Effect.provide(makeRecordingLayer(state)),
    );

  it.effect("refuses a delayed original create once its key was cancelled", () =>
    Effect.gen(function* () {
      // Review 3 #21: a negative lookup freed the caller to start another executor while the
      // original request could still commit and launch one. A cancel is durable: it cannot.
      const state: RecordingState = {};
      expect(yield* lookup(state)).toEqual({ idempotencyKey: "key_lost", state: "none" });
      expect(
        yield* cancelWorkspaceCreate({
          idempotencyKey: "key_lost",
          payload: { ownerUserId: "usr_capture" },
        }).pipe(Effect.provide(makeRecordingLayer(state))),
      ).toEqual({ idempotencyKey: "key_lost", state: "cancelled" });

      const delayed = yield* Effect.result(
        createWorkspace({ payload, headers: {} }).pipe(Effect.provide(makeRecordingLayer(state))),
      );
      expect(Result.isFailure(delayed)).toBe(true);
      if (Result.isFailure(delayed)) {
        expect(delayed.failure).toMatchObject({
          _tag: "WorkspaceConflictError",
          code: "create-cancelled",
        });
      }
      expect(state.createdKeys).toBeUndefined();
      expect(state.job).toBeUndefined();
      expect(state.publishedJobId).toBeUndefined();
      expect(yield* lookup(state)).toEqual({ idempotencyKey: "key_lost", state: "cancelled" });
    }),
  );

  it.effect("never commits a create whose key was cancelled while it was writing", () =>
    Effect.gen(function* () {
      // The cancel lands between the create's reservation and its commit point: the commit is
      // refused, so the transaction rolls back (proven against Postgres) and nothing is published.
      const state: RecordingState = {
        onInsertJob: () => {
          const row = state.reservations?.get("usr_capture/key_lost");
          if (row !== undefined) {
            state.reservations?.set("usr_capture/key_lost", { ...row, state: "cancelled" });
          }
        },
      };
      const result = yield* Effect.result(
        createWorkspace({ payload, headers: {} }).pipe(Effect.provide(makeRecordingLayer(state))),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({ code: "create-cancelled" });
      }
      expect(state.publishedJobId).toBeUndefined();
    }),
  );

  it.effect("reads a create that reserved its key and never committed as pending", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      state.reservations = new Map([
        [
          "usr_capture/key_lost",
          {
            ownerUserId: "usr_capture",
            idempotencyKey: "key_lost",
            state: "pending",
            workspaceId: null,
            launchId: "key_lost",
            cancelledAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      ]);
      expect(yield* lookup(state)).toEqual({
        idempotencyKey: "key_lost",
        state: "pending",
        launchId: "key_lost",
      });
    }),
  );
});

describe("createWorkspace · the launch identity (decision 5)", () => {
  it.effect("records the create's launch id on its attempt and answers with it", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      const answer = yield* createWorkspace({
        payload: {
          ...capturePayload("/workspace/harness-home"),
          idempotencyKey: "launch_7",
          launchId: "launch_7",
        },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(answer.launchId).toBe("launch_7");
      expect(state.attempts).toEqual([{ id: answer.runId, launchId: "launch_7" }]);
    }),
  );
});

describe("createWorkspace · the executor's control scope (SLNT-1332)", () => {
  it.effect("records the scope the create names on its attempt and answers with it", () =>
    Effect.gen(function* () {
      const state: RecordingState = {};
      const answer = yield* createWorkspace({
        payload: { ...capturePayload("/workspace/harness-home"), controlScope: "mend-exec-1" },
        headers: {},
      }).pipe(Effect.provide(makeRecordingLayer(state)));
      expect(answer.controlScope).toBe("mend-exec-1");
      expect(state.attempts).toEqual([
        { id: answer.runId, launchId: undefined, controlScope: "mend-exec-1" },
      ]);
    }),
  );

  it.effect("refuses a scope another executor holds, and launches nothing", () =>
    Effect.gen(function* () {
      const state: RecordingState = { takenControlScopes: new Set(["mend-exec-1"]) };
      const result = yield* Effect.result(
        createWorkspace({
          payload: { ...capturePayload("/workspace/harness-home"), controlScope: "mend-exec-1" },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state))),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(result.failure).toMatchObject({
          _tag: "WorkspaceConflictError",
          code: "control-scope-taken",
        });
      }
      expect(state.publishedJobId).toBeUndefined();
    }),
  );
});

describe("createWorkspace · the workspace's SSH user (Mend ADR 0016)", () => {
  const ALICE = { personId: "acct_alice", uid: 40001, home: "/home/m4lice000" };
  const BOB = { personId: "acct_bob", uid: 40002, home: "/home/m8ob00000" };

  /** A capture create whose owner map names Alice and Bob, its logins into `home`. */
  const create = (
    home: { readonly path: string; readonly uid: number },
    ownerMap: boolean = true,
  ): CreateWorkspaceRequest => {
    const base = capturePayload("/workspace/harness-home");
    const spec = captureSpec("/workspace/harness-home");
    return {
      ...base,
      sshAsOwner: true,
      spec: {
        ...spec,
        sources: {
          ...spec.sources,
          workspace: {
            ...spec.sources.workspace,
            ...(ownerMap
              ? {
                  ownerMap: {
                    gid: 40000,
                    worktreeUid: ALICE.uid,
                    people: [
                      { id: ALICE.personId, uid: ALICE.uid },
                      { id: BOB.personId, uid: BOB.uid },
                    ],
                  },
                }
              : {}),
          },
        },
        runtime: { credentialsHome: { path: home.path, uid: home.uid, gid: 40000 } },
      },
    };
  };

  const run = (state: RecordingState, payload: CreateWorkspaceRequest) =>
    createWorkspace({ payload, headers: {} }).pipe(
      Effect.result,
      Effect.provide(makeRecordingLayer(state)),
    );

  it.effect(
    "runs the sessions as the owner's bound person when the create agrees with the binding",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = { binding: ALICE };
        const result = yield* run(state, create({ path: ALICE.home, uid: ALICE.uid }));
        expect(Result.isSuccess(result)).toBe(true);
        expect(state.createdSshUsers).toEqual(["40001"]);
      }),
  );

  it.effect(
    "refuses Alice asking for Bob's home, or her own path with Bob's uid, naming no path",
    () =>
      Effect.gen(function* () {
        for (const home of [
          { path: BOB.home, uid: BOB.uid },
          { path: ALICE.home, uid: BOB.uid },
          { path: BOB.home, uid: ALICE.uid },
        ]) {
          const state: RecordingState = { binding: ALICE };
          const result = yield* run(state, create(home));
          const failure = Result.isFailure(result) ? result.failure : undefined;
          expect(failure).toBeInstanceOf(WorkspaceSshOwnerRefusedError);
          expect(failure instanceof WorkspaceSshOwnerRefusedError && failure.code).toBe(
            "ssh-owner-mismatch",
          );
          expect(failure instanceof WorkspaceSshOwnerRefusedError && failure.message).not.toContain(
            "/home/",
          );
          expect(state.createdSshUsers).toBeUndefined();
        }
      }),
  );

  it.effect("refuses a create with no owner map, and an owner bound to no person", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [RecordingState, CreateWorkspaceRequest, string]> = [
        [
          { binding: ALICE },
          create({ path: ALICE.home, uid: ALICE.uid }, false),
          "ssh-owner-needs-owner-map",
        ],
        [{}, create({ path: ALICE.home, uid: ALICE.uid }), "ssh-owner-unbound"],
      ];
      for (const [state, payload, code] of cases) {
        const result = yield* run(state, payload);
        const failure = Result.isFailure(result) ? result.failure : undefined;
        expect(failure instanceof WorkspaceSshOwnerRefusedError && failure.code).toBe(code);
        expect(state.createdSshUsers).toBeUndefined();
      }
    }),
  );

  it.effect("names nobody without sshAsOwner", () =>
    Effect.gen(function* () {
      const state: RecordingState = { binding: ALICE };
      const { sshAsOwner: _ask, ...plain } = create({ path: ALICE.home, uid: ALICE.uid });
      const result = yield* run(state, plain);
      expect(Result.isSuccess(result)).toBe(true);
      expect(state.createdSshUsers).toEqual([undefined]);
    }),
  );
});

const nativeCreateRequest = (spec: Record<string, unknown>): CreateWorkspaceRequest => ({
  ownerUserId: "usr_capture",
  registryId: "default",
  repository: "test",
  tag: "test",
  idempotencyKey: "key_native",
  spec: {
    sources: {
      workspace: {
        kind: "capture",
        endpoint: "https://mend.example.com/session/s1",
        worktreeId: "wt_1",
        harnessHome: "/workspace/harness-home",
      },
    },
    ...spec,
  },
});
const nativeRequirements = (family: string, extra: Record<string, unknown> = {}) => ({
  harness: { id: "opencode" },
  target: { os: { family }, runtime: { family: "boat", mode: "require" } },
  ...extra,
});

describe("createWorkspace image scope and Boat refusals", () => {
  const domainId = "rdm:00000000-0000-4000-8000-000000000001";
  for (const [name, spec, code] of [
    ["Arch", nativeRequirements("arch"), "runtime-os-unsupported"],
    ["Fedora", nativeRequirements("fedora"), "runtime-os-unsupported"],
    [
      "custom OCI",
      {
        harness: { id: "opencode" },
        target: {
          os: { family: "custom", baseImage: "ubuntu:24.04" },
          runtime: { family: "boat", mode: "require" },
        },
      },
      "runtime-requirement-unsupported",
    ],
    [
      "host bind",
      nativeRequirements("ubuntu", {
        sources: { workspace: { kind: "mount", hostPath: "/tmp/native-owner" } },
      }),
      "runtime-requirement-unsupported",
    ],
    // Refused by the Boat worker only, until the create refused them too.
    [
      "a git source",
      nativeRequirements("ubuntu", {
        sources: {
          workspace: { kind: "git", provider: "generic", url: "https://example.invalid/repo.git" },
        },
      }),
      "runtime-requirement-unsupported",
    ],
    [
      "dotfiles archives",
      nativeRequirements("ubuntu", { runtime: { dotfilesArchives: [{ data: "aGVsbG8=" }] } }),
      "runtime-requirement-unsupported",
    ],
    // Docker is no refusal on Boat: the VM's image carries the engine. What stops these is the
    // deployment not configuring Boat, refused like any unregistered runtime.
    [
      "Docker",
      nativeRequirements("ubuntu", { tooling: { services: { docker: { enabled: true } } } }),
      "unsupported-runtime",
    ],
    ["Ubuntu registration", nativeRequirements("ubuntu"), "unsupported-runtime"],
    ["Nix registration", nativeRequirements("nix"), "unsupported-runtime"],
  ] as const) {
    it.effect(`refuses ${name} before reserving or creating anything`, () =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        const result = yield* Effect.result(
          createWorkspace({ payload: nativeCreateRequest(spec), headers: {} }),
        ).pipe(
          Effect.provide(makeRecordingLayer(state)),
          Effect.provideService(BoatConfigured, false),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) expect(result.failure).toMatchObject({ code });
        expect(state.reservations?.size).toBe(0);
        expect(state.createdKeys).toBeUndefined();
        expect(state.attempts).toBeUndefined();
        expect(state.snapshot).toBeUndefined();
        expect(state.job).toBeUndefined();
        expect(state.publishedJobId).toBeUndefined();
      }),
    );
  }
  it.effect.skipIf(process.env.SEALANT_TEST_DATABASE_URL === undefined)(
    "refuses missing, fenced, archived, unauthorized and revoked scopes through the real authorization repository",
    () =>
      Effect.gen(function* () {
        const db = yield* Effect.promise(() =>
          databases.open(process.env.SEALANT_TEST_DATABASE_URL ?? ""),
        );
        const owner = `usr_stage2b_scope_${randomUUID()}`;
        const other = `usr_stage2b_other_${randomUUID()}`;
        yield* db.insert(user).values([
          { id: owner, name: "stage2b", email: `${owner}@example.invalid` },
          { id: other, name: "other", email: `${other}@example.invalid` },
        ]);
        const authorization = ResourceDomainRepoLayer.layer.pipe(
          Layer.provide(Layer.succeed(SealantDB, db)),
        );
        for (const kind of ["missing", "fenced", "archived", "unauthorized", "revoked"] as const) {
          const selectedDomainId = `rdm:${randomUUID()}`;
          if (kind !== "missing")
            yield* seedImageScope(db, selectedDomainId, kind === "unauthorized" ? other : owner);
          if (kind === "fenced" || kind === "archived")
            yield* setImageScopeState(db, selectedDomainId, kind);
          if (kind === "revoked") yield* revokeImageScope(db, selectedDomainId);
          const state: RecordingState = {};
          const result = yield* Effect.result(
            createWorkspace({
              payload: {
                ...nativeCreateRequest({
                  harness: { id: "opencode" },
                  sources: {
                    workspace: {
                      kind: "git",
                      provider: "generic",
                      url: "https://example.invalid/repo.git",
                    },
                  },
                }),
                ownerUserId: owner,
                imageScopeId: selectedDomainId,
              },
              headers: {},
            }),
          ).pipe(Effect.provide(Layer.mergeAll(makeRecordingLayer(state), authorization)));
          expect(Result.isFailure(result), kind).toBe(true);
          if (Result.isFailure(result))
            expect(result.failure, kind).toMatchObject({ _tag: "WorkspaceNotFoundError" });
          expect(state.reservations?.size, kind).toBe(0);
          expect(state.createdKeys, kind).toBeUndefined();
          expect(state.attempts, kind).toBeUndefined();
          expect(state.job, kind).toBeUndefined();
          expect(state.publishedJobId, kind).toBeUndefined();
        }
      }),
  );
  it.effect("stores an authorized image scope, and owner scope when omitted", () =>
    Effect.gen(function* () {
      for (const imageScopeId of [domainId, undefined]) {
        const state: RecordingState = { scopeAllowed: true };
        yield* createWorkspace({
          payload: {
            ...nativeCreateRequest({
              harness: { id: "opencode" },
              sources: {
                workspace: {
                  kind: "git",
                  provider: "generic",
                  url: "https://example.invalid/repo.git",
                },
              },
            }),
            ...(imageScopeId === undefined ? {} : { imageScopeId }),
          },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state)));
        expect(state.imageScope).toEqual(
          imageScopeId === undefined
            ? { kind: "owner", ownerUserId: "usr_capture" }
            : { kind: "resource-domain", domainId },
        );
        expect(state.scopeChecks).toBe(imageScopeId === undefined ? undefined : 1);
      }
    }),
  );
});

describe("Boat runtime selection", () => {
  const principals: readonly RequestPrincipal[] = [
    { kind: "service" },
    { kind: "bearer" },
    { kind: "gateway" },
    { kind: "open" },
    { kind: "none" },
  ];
  const create = (
    principal: RequestPrincipal,
    boatConfigured: boolean,
    explicit?: "docker" | "boat",
  ) => {
    const state: RecordingState = {};
    const payload = capturePayload("/workspace/harness-home");
    return createWorkspace({
      payload: {
        ...payload,
        spec: {
          ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(payload.spec),
          ...(explicit === undefined
            ? {}
            : {
                target: {
                  os: { family: "ubuntu" },
                  runtime: { family: explicit, mode: "require" },
                },
              }),
        },
      },
      headers: {},
    })
      .pipe(
        Effect.result,
        Effect.provide(makeRecordingLayer(state)),
        Effect.provideService(CurrentPrincipal, principal),
        Effect.provideService(BoatConfigured, boatConfigured),
      )
      .pipe(Effect.map((result) => ({ state, result })));
  };
  it.effect(
    "queues Boat for every principal that may create workspaces where Boat is configured",
    () =>
      Effect.gen(function* () {
        for (const principal of principals) {
          const { state, result } = yield* create(principal, true, "boat");
          expect(Result.isSuccess(result), principal.kind).toBe(true);
          expect(state.job, principal.kind).toMatchObject({
            target: { runtime: { family: "boat", mode: "require" } },
          });
          expect(state.imageScope, principal.kind).toEqual({
            kind: "owner",
            ownerUserId: "usr_capture",
          });
        }
      }),
  );
  it.effect(
    "never reroutes auto to Boat, whoever owns the workspace, and keeps explicit Docker",
    () =>
      Effect.gen(function* () {
        for (const principal of principals) {
          const { state, result } = yield* create(principal, true);
          expect(Result.isSuccess(result), principal.kind).toBe(true);
          expect(state.job, principal.kind).not.toMatchObject({
            target: { runtime: { family: "boat" } },
          });
        }
        const docker = yield* create({ kind: "service" }, true, "docker");
        expect(Result.isSuccess(docker.result)).toBe(true);
        expect(docker.state.job).toMatchObject({ target: { runtime: { family: "docker" } } });
      }),
  );
  it.effect("refuses Boat where it is not configured as any unregistered runtime is refused", () =>
    Effect.gen(function* () {
      for (const principal of principals) {
        const denied = yield* create(principal, false, "boat");
        expect(
          Result.isFailure(denied.result) && denied.result.failure,
          principal.kind,
        ).toMatchObject({
          _tag: "WorkspaceServiceUnavailableError",
          code: "unsupported-runtime",
          message: expect.stringContaining("SEALANT_CREDENTIALS_KEY"),
        });
        expect(denied.state.job, principal.kind).toBeUndefined();
        expect(denied.state.reservations?.size ?? 0, principal.kind).toBe(0);
      }
    }),
  );
});

/**
 * The runtime report as the API answers it, with Boat configured or not, and what the workers
 * reported (by default one launching worker with the install's own key and the gateway).
 */
const readRuntimes = (configured: boolean, resourceGateway = true) =>
  listWorkspaceRuntimes.pipe(
    Effect.provide(
      Layer.mergeAll(
        testApiEnv(),
        Layer.mock(BoatAccountRepo, {}),
        Layer.mock(BoatAccountRemovalRepo, {}),
        Layer.mock(BoatWalletRepo, {}),
        Layer.mock(BoatObjectWalletRepo, {}),
        Layer.mock(BoatInstallRepo, {
          launchReports: () =>
            Effect.succeed([
              {
                worker: "worker-test",
                launches: true,
                defaultAccount: true,
                resourceGateway,
                observedAt: new Date(),
              },
            ]),
        }),
      ),
    ),
    Effect.provideService(BoatConfigured, configured),
  );

describe("createWorkspace · the runtime table (GET /v1/workspaces/runtimes)", () => {
  const harnessHome = "/workspace/harness-home";
  const captureSource = {
    kind: "capture",
    endpoint: "https://mend.example.com/session/s1",
    worktreeId: "wt_1",
    harnessHome,
  };
  /**
   * Every way a create asks a runtime for one item of the report, as the spec it sends. `accepts`
   * is false where a supported item is still refused for a reason of its own (a mount must name a
   * path this install allows).
   */
  const ASKS: ReadonlyArray<{
    readonly name: string;
    readonly item: (support: RuntimeSupport) => RuntimeSupport["customImage"];
    readonly spec: (runtime: RuntimeAdapterId) => Record<string, unknown>;
    readonly accepts?: false;
  }> = [
    ...(["ubuntu", "nix", "arch", "fedora"] as const).map((family) => ({
      name: `the ${family} family`,
      item: (support: RuntimeSupport) => support.os[family],
      spec: (runtime: RuntimeAdapterId) => ({
        target: { os: { family }, runtime: { family: runtime, mode: "require" } },
      }),
    })),
    {
      name: "a custom base image",
      item: (support) => support.customImage,
      spec: (runtime) => ({
        target: {
          os: { family: "custom", baseImage: "ubuntu:24.04" },
          runtime: { family: runtime, mode: "require" },
        },
      }),
    },
    {
      name: "gVisor",
      item: (support) => support.gvisor,
      spec: () => ({ runtime: { ociRuntime: "runsc", network: { cloudMetadata: true } } }),
    },
    {
      name: "a mount source",
      item: (support) => support.hostDirectories,
      spec: () => ({ sources: { workspace: { kind: "mount", hostPath: "/srv/work" } } }),
      accepts: false,
    },
    {
      name: "an extra host mount",
      item: (support) => support.hostDirectories,
      spec: () => ({
        sources: {
          workspace: captureSource,
          mounts: [{ hostPath: "/srv/ref", mountPath: "/ref" }],
        },
      }),
      accepts: false,
    },
    {
      name: "a Kubernetes Secret",
      item: (support) => support.clusterEnv,
      spec: () => ({ runtime: { envFrom: [{ kind: "secret", name: "app-env" }] } }),
    },
    {
      name: "a git source",
      item: (support) => support.gitSource,
      spec: () => ({
        sources: {
          workspace: { kind: "git", provider: "generic", url: "https://example.invalid/repo.git" },
        },
      }),
    },
    {
      name: "dotfiles archives",
      item: (support) => support.dotfilesArchives,
      spec: () => ({ runtime: { dotfilesArchives: [{ data: "aGVsbG8=" }] } }),
    },
    {
      name: "Docker inside",
      item: (support) => support.docker,
      spec: () => ({ tooling: { services: { docker: { enabled: true } } } }),
    },
  ];

  const createOn = (runtime: RuntimeAdapterId, extra: Record<string, unknown>) => {
    const state: RecordingState = {};
    const { captureToken, ...uncaptured } = capturePayload(harnessHome);
    const spec = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
      uncaptured.spec,
    );
    const target = extra["target"] ?? { runtime: { family: runtime, mode: "require" } };
    const sources = Schema.decodeUnknownResult(
      Schema.Struct({ workspace: Schema.Struct({ kind: Schema.String }) }),
    )(extra["sources"]);
    const kind = Result.isSuccess(sources) ? sources.success.workspace.kind : "capture";
    const pairedNodeLayer =
      runtime === "paired-node"
        ? Layer.mock(NodePairingService, {
            assertNodeOwner: ({ nodeId, ownerUserId }) =>
              Effect.succeed({
                id: nodeId,
                ownerUserId,
                scope: "personal" as const,
                organizationId: null,
                name: "test-paired-node",
                status: "online" as const,
                activeConnectionId: "conn_test",
                capabilitiesJson: {
                  runtimes: ["docker", "host-vm"] as const,
                  os: "linux",
                  arch: "x86_64",
                  cpuCount: 8,
                  memoryBytes: 16 * 1024 ** 3,
                  diskFreeBytes: 100 * 1024 ** 3,
                  cachedImageDigests: [],
                  nodeAgentVersion: "0.1.0",
                },
                lastSeenAt: new Date(0),
                revokedAt: null,
                createdAt: new Date(0),
                updatedAt: new Date(0),
              }),
          })
        : Layer.empty;
    return createWorkspace({
      payload: {
        ...uncaptured,
        ...(kind === "capture" ? { captureToken } : {}),
        ...(runtime === "paired-node" ? { nodeId: "node_table_test" } : {}),
        spec: { ...spec, ...extra, target },
      },
      headers: {},
    })
      .pipe(
        Effect.result,
        Effect.provide(Layer.merge(makeRecordingLayer(state), pairedNodeLayer)),
        Effect.provideService(BoatConfigured, true),
      )
      .pipe(Effect.map((result) => ({ state, result })));
  };

  for (const runtime of runtimeAdapterIds)
    for (const ask of ASKS)
      it.effect(
        `${runtime}: refuses ${ask.name} with the report's sentence where it reports it unsupported`,
        () =>
          Effect.gen(function* () {
            const support = runtimeSupport(
              runtime,
              yield* runtimeInstall.pipe(Effect.provide(testApiEnv())),
            );
            const item = ask.item(support);
            const { state, result } = yield* createOn(runtime, ask.spec(runtime));
            if (item.supported) {
              if (ask.accepts !== false) expect(Result.isSuccess(result)).toBe(true);
              else
                expect(Result.isFailure(result) && result.failure).not.toBeInstanceOf(
                  WorkspaceRuntimeRequirementUnsupportedError,
                );
              return;
            }
            expect(Result.isFailure(result)).toBe(true);
            const failure = Result.isFailure(result) ? result.failure : undefined;
            const message = failure !== undefined && "message" in failure ? failure.message : "";
            if (failure instanceof WorkspaceRuntimeEnvReferencesUnsupportedError)
              expect(message.startsWith(`${item.message} This workspace names `)).toBe(true);
            else expect(message).toBe(item.message);
            expect(state.reservations?.size ?? 0).toBe(0);
            expect(state.job).toBeUndefined();
          }),
      );

  it.effect(
    "refuses a GitHub source selection on Boat as the git source it becomes, before resolving it",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        const payload = capturePayload(harnessHome);
        const result = yield* createWorkspace({
          payload: {
            ...payload,
            sourceSelection: {
              provider: "github",
              installationId: "i",
              installationRepositoryId: "r",
            },
            spec: {
              ...Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(
                payload.spec,
              ),
              target: { runtime: { family: "boat", mode: "require" } },
            },
          },
          headers: {},
        }).pipe(
          Effect.result,
          Effect.provide(makeRecordingLayer(state)),
          Effect.provideService(BoatConfigured, true),
        );
        const boat = runtimeSupport(
          "boat",
          yield* runtimeInstall.pipe(Effect.provide(testApiEnv())),
        );
        expect(Result.isFailure(result) && result.failure).toMatchObject({
          code: "runtime-requirement-unsupported",
          message: boat.gitSource.supported ? "" : boat.gitSource.message,
        });
      }),
  );

  it.effect("lists the default runtime, then Boat only where the create would launch it", () =>
    Effect.gen(function* () {
      const install = yield* runtimeInstall.pipe(Effect.provide(testApiEnv()));
      const withBoat = yield* readRuntimes(true);
      expect(withBoat.default).toBe("docker");
      expect(withBoat.runtimes).toEqual([
        runtimeSupport("docker", install),
        runtimeSupport("boat", install),
      ]);
      expect((yield* readRuntimes(false)).runtimes.map((each) => each.runtime)).toEqual(["docker"]);
    }),
  );

  it.effect("says Boat reaches no resources where no launching worker has the gateway", () =>
    Effect.gen(function* () {
      const boat = (yield* readRuntimes(true, false)).runtimes.find(
        (each) => each.runtime === "boat",
      );
      expect(boat?.resources).toEqual({
        supported: false,
        message: expect.stringContaining("its worker has no resource gateway"),
      });
    }),
  );
});

// The create payload takes a `credentials` key that the worker's blueprint schema refuses: the
// module lowers it into `runtime.credentialRefs` and must drop it from what it stores, or every
// build of such a workspace fails at `parseWorkspaceBlueprint` (hit on 0.7.0).
describe("createWorkspace credentials key", () => {
  it.effect(
    "stores a launch spec without the key, which the worker's blueprint schema accepts",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        yield* createWorkspace({
          payload: {
            ...capturePayload("/workspace/harness-home"),
            spec: { ...captureSpec("/workspace/harness-home"), credentials: {} },
          },
          headers: {},
        }).pipe(Effect.provide(makeRecordingLayer(state)));
        if (state.job === undefined) throw new Error("no job was queued");
        expect(Object.hasOwn(state.job, "credentials")).toBe(false);
        expect(Object.hasOwn(state.snapshot ?? {}, "credentials")).toBe(false);
        expect(parseWorkspaceBlueprint(state.job).sources.workspace.kind).toBe("capture");
      }),
  );

  it.effect(
    "refuses a create with secrets to seal on an install without the key, storing nothing",
    () =>
      Effect.gen(function* () {
        const state: RecordingState = {};
        const result = yield* Effect.result(
          createWorkspace({ payload: capturePayload("/workspace/harness-home"), headers: {} }),
        ).pipe(
          // The cipher the API holds without SEALANT_CREDENTIALS_KEY, over the recording one.
          Effect.provide(CredentialCipherLayer.layerUnconfigured),
          Effect.provide(makeRecordingLayer(state)),
        );

        expect(Result.isFailure(result) && result.failure).toMatchObject({
          _tag: "WorkspaceServiceUnavailableError",
          message: expect.stringContaining("SEALANT_CREDENTIALS_KEY"),
        });
        expect(state.job).toBeUndefined();
        expect(state.snapshot).toBeUndefined();
        expect(state.publishedJobId).toBeUndefined();
      }),
  );
});
