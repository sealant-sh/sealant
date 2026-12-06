/**
 * A restarted workspace applies the same dotfiles as the launch it replaces.
 *
 * The attempt snapshot is durable and API-visible, so it never holds the dotfiles archive payloads;
 * only the build job payload the worker consumes does. A restart rebuilds from the snapshot, so it
 * has to take the archives back from the previous build job, or the new workspace boots without
 * them (and its image plan loses the managers they need). These tests drive `createWorkspace` and
 * then `restartWorkspace` against one in-memory store, the way the API runs them.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  WorkspaceRuntimeRequirementUnsupportedError,
  type CreateWorkspaceRequest,
} from "@sealant/api-contracts";
import { CredentialCipher } from "@sealant/credentials";
import {
  BoatAccountRepo,
  ConnectedAccountRepo,
  ResourceDomainRepo,
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  ProfileRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceCreateReservationRepo,
  DatabaseTransaction,
  type Workspace,
  type WorkspaceAttempt,
  type WorkspaceAttemptRepoService,
  type WorkspaceAttemptSnapshot,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobRepoService,
  type WorkspaceRepoService,
  WorkspaceCaptureDrainRepo,
  WorkspaceEgressRepo,
  UserRepo,
  tombstonesOf,
  type PersonBinding,
  type WorkspaceEgressPolicy,
  type WorkspaceEgressRevocation,
  BoatAccountRemovalRepo,
  BoatWalletRepo,
  BoatObjectWalletRepo,
  BoatInstallRepo,
  ConnectedAccountSyncRepo,
  ConnectedAccountBindingRepo,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureDeletionRepo,
  WorkspaceCaptureRecoveryRepo,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
} from "@sealant/db";
import { GitHubSourceIntegrationService } from "@sealant/source-integrations";
import type { NewWorkspace } from "@sealant/validators";
import { planWorkspaceImageBuild, type PackageStandardizer } from "@sealant/workspaces";
import { Effect, Exit, Layer, Result } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import {
  PackageStandardizerService,
  WorkspaceBuildJobPublisherService,
  WorkspaceLifecyclePublisherService,
} from "../../services/control-plane-capabilities/service.js";
import { createWorkspace, restartWorkspace } from "./workspaces.module.js";

const now = new Date("2026-09-24T12:00:00.000Z");

const autoArchive = Buffer.from("auto-archive-bytes").toString("base64");
const copyArchive = Buffer.from("copy-archive-bytes").toString("base64");

const dotfilesPayload = (ownerUserId: string): CreateWorkspaceRequest => ({
  ownerUserId,
  registryId: "default",
  repository: "dotfiles-restart",
  tag: "e2e",
  spec: {
    sources: {
      workspace: {
        kind: "git",
        provider: "generic",
        url: "https://github.com/example/repo.git",
        ref: "main",
      },
    },
    harness: { id: "opencode" },
    customization: { applyDotfiles: true, defaultShell: "zsh" },
    runtime: {
      dotfilesArchives: [
        { data: autoArchive, manager: "auto", bootstrap: false },
        { data: copyArchive, manager: "copy", bootstrap: false },
      ],
    },
  },
});

/** A create whose spec says, or does not say, that its workspace is never linked to resources. */
const resourcesPayload = (ownerUserId: string, resources?: "none"): CreateWorkspaceRequest => ({
  ownerUserId,
  registryId: "default",
  repository: "resources-restart",
  tag: "e2e",
  spec: {
    sources: {
      workspace: { kind: "git", provider: "generic", url: "https://github.com/example/repo.git" },
    },
    harness: { id: "opencode" },
    ...(resources === undefined ? {} : { runtime: { resources } }),
  },
});

/** One in-memory store behind the three repositories create and restart use. */
interface Store {
  workspace?: Workspace;
  readonly attempts: Map<string, WorkspaceAttempt>;
  readonly snapshots: Map<string, NewWorkspace>;
  readonly jobs: Map<string, WorkspaceBuildJob>;
  scopeAllowed?: boolean;
  readonly stops: string[];
  /** The workspace's pinned network policy ("Apply updated policy"), and its revocations. */
  egressPolicy?: WorkspaceEgressPolicy;
  readonly revocations: WorkspaceEgressRevocation[];
  /** What publishing a build job does; succeeds unless a test swaps it. */
  publishBuild?: Effect.Effect<void>;
  /** The build jobs and attempts marked failed, by id. */
  readonly failedJobs: string[];
  readonly failedAttempts: string[];
}

const newStore = (): Store => ({
  attempts: new Map(),
  snapshots: new Map(),
  jobs: new Map(),
  stops: [],
  revocations: [],
  failedJobs: [],
  failedAttempts: [],
});

const makeLayer = (store: Store) => {
  const workspaceRepo: WorkspaceRepoService = {
    createWorkspace: (input) => {
      const workspace: Workspace = {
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
      };
      store.workspace = workspace;
      return Effect.succeed(workspace);
    },
    getWorkspaceByIdempotencyKey: () => Effect.succeed(undefined),
    getWorkspaceByAttemptId: () => Effect.die("unused"),
    getWorkspaceById: (id) =>
      Effect.succeed(store.workspace?.id === id ? store.workspace : undefined),
    linkWorkspaceAttempt: (input) => {
      if (store.workspace !== undefined) {
        store.workspace = { ...store.workspace, latestRunId: input.attemptId };
      }
      return Effect.succeed({
        workspaceId: input.workspaceId,
        runId: input.attemptId,
        relation: input.relation ?? "launch",
        linkedAt: input.linkedAt ?? now,
      });
    },
    listWorkspaces: () => Effect.succeed([]),
    listWorkspaceAttemptLinks: () => Effect.die("unused"),
    setWorkspaceName: () => Effect.die("unused"),
    setWorkspaceSshUser: () => Effect.die("unused"),
    setWorkspaceBinds: () => Effect.die("unused"),
    setWorkspaceExpiry: () => Effect.succeed(store.workspace ?? null),
    setWorkspaceStatus: (input) => {
      if (store.workspace !== undefined) {
        store.workspace = { ...store.workspace, status: input.status };
      }
      return Effect.succeed(store.workspace ?? null);
    },
  };

  const attemptRepo: WorkspaceAttemptRepoService = {
    createQueuedAttempt: (input) => {
      const attempt: WorkspaceAttempt = {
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
        launchId: input.launchId ?? null,
        controlScope: input.controlScope ?? null,
        queuedAt: input.queuedAt ?? now,
        startedAt: null,
        finishedAt: null,
        durationMs: null,
        createdAt: now,
        updatedAt: now,
      };
      store.attempts.set(attempt.id, attempt);
      return Effect.succeed(attempt);
    },
    getAttemptById: (id) => Effect.succeed(store.attempts.get(id)),
    getAttemptSnapshotByRunId: (runId) => {
      const spec = store.snapshots.get(runId);
      return Effect.succeed<WorkspaceAttemptSnapshot | undefined>(
        spec === undefined
          ? undefined
          : {
              runId,
              userSpecPayload: spec,
              resolvedSpecPayload: spec,
              blueprintPayload: spec,
              profileConfigSnapshot: null,
              repositoryProfileConfigSnapshot: null,
              createdAt: now,
            },
      );
    },
    setAttemptSnapshot: (input) => {
      store.snapshots.set(input.runId, input.specPayload);
      return Effect.succeed<WorkspaceAttemptSnapshot>({
        runId: input.runId,
        userSpecPayload: input.specPayload,
        resolvedSpecPayload: input.specPayload,
        blueprintPayload: input.specPayload,
        profileConfigSnapshot: null,
        repositoryProfileConfigSnapshot: null,
        createdAt: now,
      });
    },
    markAttemptRunning: () => Effect.die("unused"),
    markAttemptSucceeded: () => Effect.die("unused"),
    markAttemptFailed: (input) => {
      store.failedAttempts.push(input.id);
      return Effect.succeed(null);
    },
    markAttemptCancelled: () => Effect.die("unused"),
    listAttempts: () => Effect.die("unused"),
  };

  const buildJobRepo: WorkspaceBuildJobRepoService & WorkspaceBuildJobStateRepoService = {
    insertQueuedJob: (input) => {
      const job: WorkspaceBuildJob = {
        imageScope: input.imageScope ?? null,
        publication: null,
        publicationId: null,
        id: input.id,
        runId: input.runId ?? null,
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
      };
      store.jobs.set(input.runId ?? input.id, job);
      return Effect.succeed(job);
    },
    getJobById: () => Effect.die("unused"),
    getJobByIdempotencyKey: () => Effect.die("unused"),
    getLatestJobByRunId: (runId) => Effect.succeed(store.jobs.get(runId)),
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
    markJobFailed: (input) => {
      store.failedJobs.push(input.id);
      return Effect.succeed(null);
    },
    clearSecretEnv: () => Effect.die("unused"),
    listPublishedImages: () => Effect.die("unused"),
  };

  const packageStandardizer: PackageStandardizer = {
    resolvePackage: () => Effect.die("unused"),
  };

  return Layer.mergeAll(
    testApiEnv(),
    Layer.mergeAll(
      Layer.mock(ConnectedAccountRepo, {}),
      Layer.mock(ConnectedAccountSyncRepo, {}),
      Layer.mock(ConnectedAccountBindingRepo, {}),
    ),
    // No spec here names a Boat account.
    Layer.mergeAll(
      Layer.mergeAll(
        Layer.mock(BoatAccountRepo, {}),
        Layer.mock(BoatAccountRemovalRepo, {}),
        Layer.mock(BoatWalletRepo, {}),
        Layer.mock(BoatObjectWalletRepo, {}),
        Layer.mock(BoatInstallRepo, {}),
      ),
      Layer.mock(BoatAccountRemovalRepo, {}),
      Layer.mock(BoatWalletRepo, {}),
      Layer.mock(BoatObjectWalletRepo, {}),
      Layer.mock(BoatInstallRepo, {}),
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
      getPersonBinding: () => Effect.succeed<PersonBinding | undefined>(undefined),
    }),
    Layer.succeed(WorkspaceAttemptRepo, attemptRepo),
    Layer.succeed(WorkspaceBuildJobRepo, buildJobRepo),
    Layer.succeed(WorkspaceBuildJobStateRepo, buildJobRepo),
    Layer.mock(ResourceDomainRepo, {
      canUseImages: () => Effect.sync(() => store.scopeAllowed === true),
    }),
    // No capture drain is recorded: nothing is retained.
    Layer.mergeAll(
      Layer.mock(WorkspaceCaptureDrainRepo, { getByRunId: () => Effect.succeed(undefined) }),
      Layer.mock(WorkspaceCaptureObservationRepo, {}),
      Layer.mock(WorkspaceCaptureDeletionRepo, {}),
      Layer.mock(WorkspaceCaptureRecoveryRepo, {}),
    ),
    // No create here has a network policy or brokered secrets: a restart reads what a test pins.
    Layer.mock(WorkspaceEgressRepo, {
      getPolicy: () => Effect.succeed(store.egressPolicy),
      tombstones: () =>
        Effect.succeed(
          tombstonesOf(store.egressPolicy?.revocationWatermark ?? 0, store.revocations),
        ),
    }),
    // The restart reads the previous executor's row only to link to its launch.
    Layer.mergeAll(
      Layer.mock(WorkspaceRuntimeInstanceRepo, {
        getRuntimeInstanceByRunId: () => Effect.succeed(undefined),
      }),
      Layer.mock(WorkspaceRuntimeLaunchRepo, {}),
      Layer.mock(WorkspaceRuntimeRemainsRepo, {}),
    ),
    // No idempotency key in these creates: no reservation; the transaction passes through.
    Layer.mock(WorkspaceCreateReservationRepo, {}),
    Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
    Layer.succeed(PackageStandardizerService, packageStandardizer),
    Layer.succeed(CredentialCipher, {
      encrypt: () => Effect.die("unused"),
      decrypt: () => Effect.die("unused"),
    }),
    Layer.succeed(WorkspaceBuildJobPublisherService, {
      publishRequested: () => Effect.suspend(() => store.publishBuild ?? Effect.void),
    }),
    Layer.succeed(WorkspaceLifecyclePublisherService, {
      publishStopRequested: ({ runId }) => {
        store.stops.push(runId);
        return Effect.void;
      },
    }),
  );
};

/** The launch settled, so a restart is allowed. */
const settle = (store: Store, runId: string): void => {
  const attempt = store.attempts.get(runId);
  if (attempt !== undefined) {
    store.attempts.set(runId, { ...attempt, status: "succeeded" });
  }
  if (store.workspace !== undefined) {
    store.workspace = { ...store.workspace, status: "ready" };
  }
};

const archivesOf = (spec: NewWorkspace | undefined) =>
  spec?.runtime.dotfilesArchives.map((archive) => ({
    data: archive.data,
    manager: archive.manager,
  }));

const expectedArchives = [
  { data: autoArchive, manager: "auto" },
  { data: copyArchive, manager: "copy" },
];

describe("restartWorkspace dotfiles", () => {
  it.effect(
    "preserves a selected image scope on restart and refuses its revocation before another job",
    () =>
      Effect.gen(function* () {
        const store = newStore();
        store.scopeAllowed = true;
        const domainId = "rdm:00000000-0000-4000-8000-000000000001";
        yield* Effect.gen(function* () {
          const owner = "usr_scope_restart";
          const created = yield* createWorkspace({
            payload: { ...dotfilesPayload(owner), imageScopeId: domainId },
            headers: {},
          });
          settle(store, store.workspace?.latestRunId ?? "");
          const restarted = yield* restartWorkspace({
            workspaceId: created.workspaceId,
            payload: { ownerUserId: owner },
          });
          expect(store.jobs.get(restarted.runId)?.imageScope).toEqual({
            kind: "resource-domain",
            domainId,
          });
          settle(store, restarted.runId);
          store.scopeAllowed = false;
          const count = store.jobs.size;
          const refused = yield* Effect.result(
            restartWorkspace({ workspaceId: created.workspaceId, payload: { ownerUserId: owner } }),
          );
          expect(Result.isFailure(refused)).toBe(true);
          expect(store.jobs.size).toBe(count);
        }).pipe(Effect.provide(makeLayer(store)));
      }),
  );

  it.effect(
    "stores `runtime.resources` with the workspace on create, and a restart launches with the same answer",
    () =>
      Effect.gen(function* () {
        for (const resources of ["none", undefined] as const) {
          const store = newStore();
          yield* Effect.gen(function* () {
            const owner = `usr_resources_${resources ?? "default"}`;
            const created = yield* createWorkspace({
              payload: resourcesPayload(owner, resources),
              headers: {},
            });
            const firstRunId = store.workspace?.latestRunId ?? "";
            // What the worker launches from, and what every later read (a restart, a link) reads.
            expect(store.jobs.get(firstRunId)?.requestPayload.runtime.resources).toBe(resources);
            expect(store.snapshots.get(firstRunId)?.runtime.resources).toBe(resources);
            settle(store, firstRunId);
            const restarted = yield* restartWorkspace({
              workspaceId: created.workspaceId,
              payload: { ownerUserId: owner },
            });
            expect(restarted.runId).not.toBe(firstRunId);
            expect(store.jobs.get(restarted.runId)?.requestPayload.runtime.resources).toBe(
              resources,
            );
            expect(store.snapshots.get(restarted.runId)?.runtime.resources).toBe(resources);
            // Absent stays absent: nothing is written for a workspace created without the option.
            if (resources === undefined)
              expect(store.jobs.get(restarted.runId)?.requestPayload.runtime).not.toHaveProperty(
                "resources",
              );
          }).pipe(Effect.provide(makeLayer(store)));
        }
      }),
  );

  it.effect("refuses a `runtime.resources` value it does not know at create", () =>
    Effect.gen(function* () {
      const store = newStore();
      const refused = yield* Effect.result(
        createWorkspace({
          payload: {
            ownerUserId: "usr_resources_invalid",
            registryId: "default",
            repository: "resources-invalid",
            tag: "e2e",
            spec: {
              sources: {
                workspace: {
                  kind: "git",
                  provider: "generic",
                  url: "https://github.com/example/repo.git",
                },
              },
              harness: { id: "opencode" },
              runtime: { resources: "all" },
            },
          },
          headers: {},
        }),
      ).pipe(Effect.provide(makeLayer(store)));
      expect(Result.isFailure(refused) && refused.failure).toMatchObject({
        _tag: "WorkspaceBadRequestError",
      });
      expect(store.jobs.size).toBe(0);
    }),
  );

  it.effect("keeps the archives out of the snapshot and in the build job on create", () =>
    Effect.gen(function* () {
      const store = newStore();
      yield* Effect.gen(function* () {
        yield* createWorkspace({ payload: dotfilesPayload("usr_dotfiles_create"), headers: {} });
        const runId = store.workspace?.latestRunId ?? "";
        expect(archivesOf(store.snapshots.get(runId))).toEqual([]);
        expect(archivesOf(store.jobs.get(runId)?.requestPayload)).toEqual(expectedArchives);
      }).pipe(Effect.provide(makeLayer(store)));
    }),
  );

  it.effect("re-stages the previous launch's archives, in order, on the restart's build job", () =>
    Effect.gen(function* () {
      const store = newStore();
      yield* Effect.gen(function* () {
        const owner = "usr_dotfiles_restart";
        const created = yield* createWorkspace({ payload: dotfilesPayload(owner), headers: {} });
        const firstRunId = store.workspace?.latestRunId ?? "";
        settle(store, firstRunId);

        const restarted = yield* restartWorkspace({
          workspaceId: created.workspaceId,
          payload: { ownerUserId: owner },
        });
        expect(restarted.runId).not.toBe(firstRunId);
        expect(store.stops).toEqual([firstRunId]);

        const job = store.jobs.get(restarted.runId);
        expect(archivesOf(job?.requestPayload)).toEqual(expectedArchives);
        expect(job?.requestPayload.customization).toMatchObject({
          applyDotfiles: true,
          defaultShell: "zsh",
        });
        // The image plan is the first launch's: the same recipe, managers included.
        const firstJob = store.jobs.get(firstRunId)?.requestPayload;
        if (firstJob === undefined || job === undefined) throw new Error("no recorded build job");
        const restartPlan = planWorkspaceImageBuild({
          platform: "linux/amd64",
          blueprint: job.requestPayload,
        }).containerfile;
        expect(restartPlan).toBe(
          planWorkspaceImageBuild({ platform: "linux/amd64", blueprint: firstJob }).containerfile,
        );
        expect(restartPlan).toMatch(/\bstow\b/);
        expect(restartPlan).toMatch(/\bchezmoi\b/);
        // The restart's own snapshot stays free of the payloads, like the create's.
        expect(archivesOf(store.snapshots.get(restarted.runId))).toEqual([]);

        // A restart of the restart still finds them: the restart's job is now the previous one.
        settle(store, restarted.runId);
        const again = yield* restartWorkspace({
          workspaceId: created.workspaceId,
          payload: { ownerUserId: owner },
        });
        expect(archivesOf(store.jobs.get(again.runId)?.requestPayload)).toEqual(expectedArchives);
      }).pipe(Effect.provide(makeLayer(store)));
    }),
  );

  it.effect("refuses a restart whose recorded archives do not parse instead of dropping them", () =>
    Effect.gen(function* () {
      const store = newStore();
      yield* Effect.gen(function* () {
        const owner = "usr_dotfiles_corrupt";
        const created = yield* createWorkspace({ payload: dotfilesPayload(owner), headers: {} });
        const runId = store.workspace?.latestRunId ?? "";
        settle(store, runId);
        const job = store.jobs.get(runId);
        if (job === undefined) throw new Error("the create recorded no build job");
        store.jobs.set(runId, {
          ...job,
          requestPayload: {
            ...job.requestPayload,
            runtime: {
              ...job.requestPayload.runtime,
              dotfilesArchives: [{ data: "not base64!", bootstrap: false }],
            },
          },
        });

        const result = yield* Effect.result(
          restartWorkspace({ workspaceId: created.workspaceId, payload: { ownerUserId: owner } }),
        );
        expect(Result.isFailure(result)).toBe(true);
        if (Result.isFailure(result)) {
          expect(result.failure.message).toContain("dotfiles archives");
        }
        expect(store.stops).toEqual([]);
      }).pipe(Effect.provide(makeLayer(store)));
    }),
  );
});

describe("restartWorkspace · the workspace's pinned network policy", () => {
  const pinnedPolicy = (
    networkPolicy: WorkspaceEgressPolicy["networkPolicy"],
    revocationWatermark = 0,
  ): WorkspaceEgressPolicy => ({
    workspaceId: "",
    networkPolicy,
    brokeredSecrets: [],
    brokeredValuesSealed: null,
    encryptionKeyId: null,
    revocationWatermark,
    policyRevision: 1,
    createdAt: now,
    updatedAt: now,
  });

  /** Create, settle, apply `prepare`, then restart: what came of it, and what the restart spent. */
  const restartAfter = (owner: string, prepare: (store: Store, runId: string) => void) => {
    const store = newStore();
    return Effect.gen(function* () {
      const created = yield* createWorkspace({ payload: resourcesPayload(owner), headers: {} });
      const runId = store.workspace?.latestRunId ?? "";
      settle(store, runId);
      prepare(store, runId);
      const jobs = store.jobs.size;
      const result = yield* Effect.result(
        restartWorkspace({ workspaceId: created.workspaceId, payload: { ownerUserId: owner } }),
      );
      return { result, stops: store.stops, newJobs: store.jobs.size - jobs };
    }).pipe(Effect.provide(makeLayer(store)));
  };

  it.effect("judges the pinned policy, not the one created with, before stopping the old run", () =>
    Effect.gen(function* () {
      // A Docker workspace whose updated policy asks for its own VM: the worker would refuse it.
      const { result, stops, newJobs } = yield* restartAfter("usr_pinned_vm", (store) => {
        store.egressPolicy = pinnedPolicy({
          mode: "standard",
          policyHash: "ph_vm",
          requireVmIsolation: true,
          allowHosts: [],
        });
      });
      expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
        WorkspaceRuntimeRequirementUnsupportedError,
      );
      expect(stops).toEqual([]);
      expect(newJobs).toBe(0);
    }),
  );

  it.effect(
    "refuses a workspace holding revoked hosts on a runtime that runs no egress proxy",
    () =>
      Effect.gen(function* () {
        const { result, stops, newJobs } = yield* restartAfter(
          "usr_revoked_k8s",
          (store, runId) => {
            const spec = store.snapshots.get(runId);
            if (spec === undefined) throw new Error("the create recorded no snapshot");
            store.snapshots.set(runId, {
              ...spec,
              target: { ...spec.target, runtime: { ...spec.target.runtime, family: "k8s" } },
            });
            store.egressPolicy = pinnedPolicy(null, 1);
            store.revocations.push({
              id: 1,
              workspaceId: store.workspace?.id ?? "",
              revocationWatermark: 1,
              kind: "host",
              target: "api.vercel.com",
              createdAt: now,
            });
          },
        );
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
          WorkspaceRuntimeRequirementUnsupportedError,
        );
        if (Result.isFailure(result)) expect(result.failure.message).toContain("api.vercel.com");
        expect(stops).toEqual([]);
        expect(newJobs).toBe(0);
      }),
  );

  it.effect("restarts a Docker workspace holding revoked hosts: its proxy refuses them", () =>
    Effect.gen(function* () {
      const { result, stops, newJobs } = yield* restartAfter("usr_revoked_docker", (store) => {
        store.egressPolicy = pinnedPolicy(null, 1);
        store.revocations.push({
          id: 1,
          workspaceId: store.workspace?.id ?? "",
          revocationWatermark: 1,
          kind: "host",
          target: "api.vercel.com",
          createdAt: now,
        });
      });
      expect(Result.isSuccess(result)).toBe(true);
      expect(stops).toHaveLength(1);
      expect(newJobs).toBe(1);
    }),
  );

  it.effect(
    "refuses a Docker workspace holding revoked hosts that runs Docker inside, past its proxy",
    () =>
      Effect.gen(function* () {
        const { result, stops, newJobs } = yield* restartAfter(
          "usr_revoked_dind",
          (store, runId) => {
            const spec = store.snapshots.get(runId);
            if (spec === undefined) throw new Error("the create recorded no snapshot");
            store.snapshots.set(runId, {
              ...spec,
              tooling: { ...spec.tooling, services: { docker: { enabled: true } } },
            });
            store.egressPolicy = pinnedPolicy(null, 1);
            store.revocations.push({
              id: 1,
              workspaceId: store.workspace?.id ?? "",
              revocationWatermark: 1,
              kind: "host",
              target: "api.vercel.com",
              createdAt: now,
            });
          },
        );
        expect(Result.isFailure(result) && result.failure).toBeInstanceOf(
          WorkspaceRuntimeRequirementUnsupportedError,
        );
        expect(stops).toEqual([]);
        expect(newJobs).toBe(0);
      }),
  );

  it.effect(
    "restarts a Docker workspace with Docker inside after a revocation of all: no host was stored",
    () =>
      Effect.gen(function* () {
        const { result, stops, newJobs } = yield* restartAfter(
          "usr_revoked_all_dind",
          (store, runId) => {
            const spec = store.snapshots.get(runId);
            if (spec === undefined) throw new Error("the create recorded no snapshot");
            store.snapshots.set(runId, {
              ...spec,
              tooling: { ...spec.tooling, services: { docker: { enabled: true } } },
            });
            store.egressPolicy = pinnedPolicy(null, 1);
            const workspaceId = store.workspace?.id ?? "";
            store.revocations.push(
              {
                id: 1,
                workspaceId,
                revocationWatermark: 1,
                kind: "secret",
                target: "sec_vercel",
                createdAt: now,
              },
              {
                id: 2,
                workspaceId,
                revocationWatermark: 1,
                kind: "all",
                target: null,
                createdAt: now,
              },
            );
          },
        );
        expect(Result.isSuccess(result)).toBe(true);
        expect(stops).toHaveLength(1);
        expect(newJobs).toBe(1);
      }),
  );
});

describe("restartWorkspace · a build publish that never finishes", () => {
  for (const [ending, publish] of [
    ["a defect", Effect.die(new Error("publisher crashed"))],
    ["an interruption", Effect.interrupt],
  ] as const) {
    it.effect(`marks the restart failed when ${ending} ends the publish`, () =>
      Effect.gen(function* () {
        const store = newStore();
        yield* Effect.gen(function* () {
          const owner = "usr_restart_publish";
          const created = yield* createWorkspace({ payload: dotfilesPayload(owner), headers: {} });
          settle(store, store.workspace?.latestRunId ?? "");

          store.publishBuild = publish;
          const exit = yield* Effect.exit(
            restartWorkspace({ workspaceId: created.workspaceId, payload: { ownerUserId: owner } }),
          );
          expect(Exit.isFailure(exit)).toBe(true);

          const restartRunId = store.workspace?.latestRunId ?? "";
          const restartJob = store.jobs.get(restartRunId);
          expect(restartJob).toBeDefined();
          expect(store.failedJobs).toEqual([restartJob?.id]);
          expect(store.failedAttempts).toEqual([restartRunId]);
          expect(store.workspace?.status).toBe("failed");
        }).pipe(Effect.provide(makeLayer(store)));
      }),
    );
  }
});
