import { randomUUID } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import { workspacePublicationSchema as publicPublicationSchema } from "@sealant/api-contracts";
import { sha256Hex, type CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  CredentialPlacementRepo,
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceBuildJobRepoUnexpectedError,
  WorkspaceCredentialHomeRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  WorkspaceBuildJobRepoLayer,
  WorkspaceBuildJobStateRepoLayer,
  WorkspaceBuildJobStateRepo,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  CredentialPlacementRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceCredentialHomeRepoLayer,
  WorkspaceRepoLayer,
  ResourceDomainRepoLayer,
  WorkspaceEgressRepoLayer,
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { nativeConsumerRows } from "@sealant/db/testing/native-publications";
import {
  seedImageScope,
  revokeImageScope,
  takeWorkspaceJobClaim,
  corruptWorkspacePublication,
  openWorkspaceJobTestDatabase,
  type WorkspaceJobTestDatabase,
} from "@sealant/db/testing/workspace-publications";
import {
  nativeArtifactConsumerSchema,
  newWorkspaceSchema,
  type NativePublicationKey,
  type NativePublication,
} from "@sealant/validators";
import { Effect, Layer, Schema, type Types } from "effect";
import { afterAll, beforeAll } from "vitest";

import { resolveWorkspacePublication, resolveWorkspacePublishedImage } from "../api/workspace.js";
import { nativeBuilderFixture } from "../images/boat/builder.fixture.js";
import type { IBoatSnapshotBuilder } from "../images/boat/builder.js";
import * as BoatNativeCatalogLayer from "../images/boat/catalog/layer.js";
import {
  BoatNativeCatalog,
  BoatNativeCatalogTarget,
  NativeCatalogError,
} from "../images/boat/catalog/service.js";
import * as BoatImageInspectionLayer from "../images/boat/inspection/layer.js";
import { BoatImageInspection, BoatInspectionBundle } from "../images/boat/inspection/service.js";
import { boatProofConfigSchema } from "../operator/boat-live-check.js";
import { testBoatProofCore } from "../operator/boat-proof-core.fixture.js";
import type { RegistryClient } from "../registry/client.js";
import { BoatAdapterError } from "../runtime/boat/adapter.js";
import { BoatApiError } from "../runtime/boat/config.js";
import { BoatExecutionError } from "../runtime/boat/execution/shared.js";
import { boatLaunchDiagnostic } from "../runtime/boat/launch-diagnostics.js";
import { LaunchRetainedError } from "../runtime/launch-retention.js";
import { callHook, effectCalls } from "../runtime/runtime-adapter.fixture.js";
import type { RuntimeAdapter, RuntimeLaunch } from "../runtime/runtime-adapter.js";
import { adapterFail, runtimeAdapterError } from "../runtime/runtime-call.js";
import { BoatResourcesError } from "./boat-resources/service.js";
import { processWorkspaceBuildJob, reapStaleWorkspaceBuildJobs } from "./build-job.fixture.js";
import { processWorkspaceBuildJobEffect } from "./process-workspace-build-job.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const databaseUrl = process.env.SEALANT_TEST_DATABASE_URL;
const enabled = databaseUrl !== undefined && process.env.SEALANT_BOAT_RUNTIME_BUNDLE !== undefined;
const forbidden = async (): Promise<never> => {
  throw new Error("Native publication touched the OCI registry.");
};
const registry: RegistryClient = {
  ping: forbidden,
  repositoryExists: forbidden,
  listTags: forbidden,
  getManifest: forbidden,
  headManifest: forbidden,
  discoverExtensions: forbidden,
  publishOciImage: forbidden,
  deleteImage: forbidden,
};

const setup = async (
  onBuild?: () => Promise<void>,
  waitBeforeBuild?: () => Promise<void>,
  url: string = databaseUrl ?? "",
  mode: Parameters<typeof nativeBuilderFixture>[0] = "normal",
) => {
  const db = await databases.open(url);
  const owner = `usr_stage2b_${randomUUID()}`;
  await Effect.runPromise(
    db.insert(user).values({ id: owner, name: "stage2b", email: `${owner}@example.invalid` }),
  );
  const fixture = await nativeBuilderFixture(mode);
  const builder: IBoatSnapshotBuilder = {
    plan: fixture.builder.plan.bind(fixture.builder),
    build: async (input) => {
      await waitBeforeBuild?.();
      const result = await fixture.builder.build(input);
      await onBuild?.();
      return result;
    },
    findPublished: fixture.builder.findPublished.bind(fixture.builder),
    remove: fixture.builder.remove.bind(fixture.builder),
    cleanup: fixture.builder.cleanup.bind(fixture.builder),
    journals: fixture.builder.journals.bind(fixture.builder),
    reconcileBuild: fixture.builder.reconcileBuild.bind(fixture.builder),
  };
  const catalog = await Effect.runPromise(
    BoatNativeCatalog.pipe(
      Effect.provide(
        BoatNativeCatalogLayer.layer.pipe(
          Layer.provide([
            Layer.succeed(SealantDB, db),
            Layer.succeed(BoatNativeCatalogTarget, { deploymentId: owner, builder }),
          ]),
        ),
      ),
    ),
  );
  const repoLayer = Layer.mergeAll(
    ConnectedAccountRepoLayer.layer,
    ConnectedAccountSyncRepoLayer.layer,
    ConnectedAccountBindingRepoLayer.layer,
    WorkspaceAttemptRepoLayer.layer,
    CredentialPlacementRepoLayer.layer,
    WorkspaceBuildJobRepoLayer.layer,
    WorkspaceBuildJobStateRepoLayer.layer,
    WorkspaceRuntimeInstanceRepoLayer.layer,
    WorkspaceRuntimeLaunchRepoLayer.layer,
    WorkspaceRuntimeRemainsRepoLayer.layer,
    WorkspaceRepoLayer.layer,
    WorkspaceCredentialHomeRepoLayer.layer,
    WorkspaceCaptureDrainRepoLayer.layer,
    WorkspaceCaptureObservationRepoLayer.layer,
    WorkspaceCaptureDeletionRepoLayer.layer,
    WorkspaceCaptureRecoveryRepoLayer.layer,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));
  const repos = await Effect.runPromise(
    Effect.gen(function* () {
      return {
        jobs: yield* WorkspaceBuildJobRepo,
        jobStates: yield* WorkspaceBuildJobStateRepo,
        attempts: yield* WorkspaceAttemptRepo,
        instances: yield* WorkspaceRuntimeInstanceRepo,
        workspaces: yield* WorkspaceRepo,
        accounts: yield* ConnectedAccountRepo,
        homes: yield* WorkspaceCredentialHomeRepo,
        placements: yield* CredentialPlacementRepo,
      };
    }).pipe(Effect.provide(repoLayer)),
  );
  const spec = Schema.decodeUnknownSync(newWorkspaceSchema)({
    ...fixture.spec,
    target: { ...fixture.spec.target, runtime: { family: "boat", mode: "require" } },
  });
  const launches: NativePublication[] = [];
  const launchInputs: RuntimeLaunch<NativePublication>[] = [];
  const adapter: RuntimeAdapter<NativePublication> = {
    id: "boat",
    supports: () => ({ supported: true }),
    ...effectCalls({
      launch: async (input, hooks) => {
        launches.push(input.publication);
        launchInputs.push(input);
        const identity = {
          adapter: "boat" as const,
          resourceId: `test-${input.runId}`,
          reference: `test-${input.runId}`,
        };
        await callHook(hooks?.onStarted, identity);
        await callHook(hooks?.onReady, identity);
        return { ...identity, status: "ready" };
      },
      stop: forbidden,
    }),
  };
  const enqueue = async (
    scope: NativePublicationKey["scope"] = { kind: "owner", ownerUserId: owner },
    availableAt?: Date,
    launch?: { spec: typeof spec; secretEnvSealed: string },
  ) => {
    const attempt = await Effect.runPromise(
      repos.attempts.createQueuedAttempt({ id: randomUUID(), ownerUserId: owner }),
    );
    const runId = attempt.id,
      id = randomUUID();
    await Effect.runPromise(
      repos.jobs.insertQueuedJob({
        id,
        runId,
        registryId: "stage2b",
        repository: "stage2b",
        tag: "test",
        requestPayload: launch?.spec ?? spec,
        ...(launch === undefined ? {} : { secretEnvSealed: launch.secretEnvSealed }),
        ...(availableAt === undefined ? {} : { availableAt }),
        imageScope: scope,
      }),
    );
    return {
      id,
      runId,
      scope,
      consumer: () =>
        Schema.decodeUnknownSync(nativeArtifactConsumerSchema)({ runId, runtimeInstanceId: runId }),
    };
  };
  const options = (id: string) => ({
    db,
    jobId: id,
    workerId: "stage2b",
    leaseDurationMs: 300,
    runtimes: [{ kind: "boat-native" as const, artifacts: catalog, adapter }],
    defaultRuntimeAdapterId: "boat" as const,
    registryClient: registry,
    launchMaterialStager: {
      stage: async () => ({}),
      removeSecretEnv: async () => undefined,
      removeAll: async () => undefined,
    },
  });
  return {
    db,
    owner,
    fixture,
    catalog,
    adapter,
    ...repos,
    spec,
    launches,
    launchInputs,
    enqueue,
    options,
  };
};

const noop = async () => {};

/** Runs `run` on a database a `beforeAll` opened, read when the test runs. */
const on =
  (name: string, database: () => WorkspaceJobTestDatabase | undefined) =>
  <A, E, R>(run: (url: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const opened = database();
      return opened === undefined
        ? Effect.die(new Error(`the ${name} database was not opened`))
        : run(opened.url);
    });

describe.skipIf(!enabled)("native publication worker and persistence (disposable Postgres)", () => {
  // Tests that need a database no other file writes to share one, made once for the file: making
  // and migrating one takes about a thousand round trips, which on a loaded machine left a test's
  // own work no room in its timeout. They run one after another, each under an owner and a
  // deployment of its own. The lost-wakeup test reaps from the whole queue, so its queue holds only
  // its own jobs.
  let isolated: WorkspaceJobTestDatabase | undefined;
  let emptyQueue: WorkspaceJobTestDatabase | undefined;
  beforeAll(async () => {
    const [first, second] = await Promise.allSettled([
      openWorkspaceJobTestDatabase(databaseUrl ?? ""),
      openWorkspaceJobTestDatabase(databaseUrl ?? ""),
    ]);
    // Keep whichever opened, so afterAll drops it even when the other failed.
    if (first.status === "fulfilled") isolated = first.value;
    if (second.status === "fulfilled") emptyQueue = second.value;
    for (const opening of [first, second]) if (opening.status === "rejected") throw opening.reason;
  });
  afterAll(async () => {
    await Promise.all([isolated?.drop(), emptyQueue?.drop()]);
  });
  const onIsolatedDatabase = on("isolated", () => isolated);
  const onEmptyQueue = on("empty-queue", () => emptyQueue);

  it.live(
    "accounts only for ready owned publication snapshots with the provider's exact immutable identity",
    () =>
      Effect.gen(function* () {
        yield* onIsolatedDatabase((url) =>
          Effect.gen(function* () {
            const s = yield* Effect.promise(() => setup(undefined, undefined, url));
            const job = yield* Effect.promise(() => s.enqueue());
            yield* Effect.promise(() => processWorkspaceBuildJob(s.options(job.id)));
            const publication = s.launches[0];
            if (publication === undefined) throw new Error("missing ready publication");
            const core = testBoatProofCore({
              config: Schema.decodeUnknownSync(boatProofConfigSchema)({
                origin: "https://mend.example.invalid",
                projectId: "proof",
                ownerId: s.owner,
                deploymentId: s.owner,
                resourceHost: "db",
                resourcePort: 5432,
              }),
              databaseUrl: url,
              builderOwner: s.fixture.owner,
              journalDirectory: s.fixture.root,
              api: s.fixture.api,
            });
            // The core is disposed however the checks end.
            yield* Effect.gen(function* () {
              const census = {
                snapshots: [publication.snapshot.identity.name, "unexplained"],
                sandboxes: ["bx_3456789a"],
                pages: 1,
              };
              expect(yield* Effect.promise(() => core.accountInventory(census))).toEqual({
                ...census,
                retainedSnapshots: [
                  {
                    publicationId: publication.publicationId,
                    name: publication.snapshot.identity.name,
                  },
                ],
              });
              s.fixture.replaceSnapshot(publication.snapshot.identity.name);
              expect(yield* Effect.promise(() => core.accountInventory(census))).toEqual({
                ...census,
                retainedSnapshots: [],
              });
            }).pipe(Effect.ensuring(Effect.promise(() => core.dispose())));
          }),
        );
      }),
  );
  it.live("logs safe guest command diagnostics through the real failed build job", () =>
    Effect.gen(function* () {
      yield* onIsolatedDatabase((url) =>
        Effect.gen(function* () {
          const s = yield* Effect.promise(() => setup(undefined, undefined, url, "command-failed"));
          const job = yield* Effect.promise(() => s.enqueue());
          yield* Effect.promise(() =>
            expect(processWorkspaceBuildJob(s.options(job.id))).rejects.toMatchObject({
              _tag: "WorkspaceBuildJobProcessingError",
              message: expect.stringContaining("installer refused package"),
              cause: {
                _tag: "NativeCatalogError",
                commandFailure: { step: "install-recipe", exitCode: 42, timedOut: false },
              },
            }),
          );
          const stored = yield* s.jobs.getJobById(job.id);
          expect(stored?.status).toBe("failed");
          expect(stored?.errorMessage).toContain("installer refused package");
          expect(JSON.stringify(stored)).not.toContain("fixture-private-token");
          expect(s.launches).toEqual([]);
          expect(s.fixture.deleted()).toBe(true);
          expect(s.fixture.posts()).toBe(0);
        }),
      );
    }),
  );

  it.live.each(["transport-failed", "provider-http-failed", "status-http-failed"] as const)(
    "logs safe provider failure through the real build job: %s",
    (mode) =>
      Effect.gen(function* () {
        yield* onIsolatedDatabase((url) =>
          Effect.gen(function* () {
            const s = yield* Effect.promise(() => setup(undefined, undefined, url, mode));
            const job = yield* Effect.promise(() => s.enqueue());
            const operation = mode === "status-http-failed" ? "commandStatus" : "execute";
            const providerFailure = {
              operation,
              status: mode === "transport-failed" ? null : 503,
              causeClass: mode === "transport-failed" ? "UND_ERR_SOCKET" : null,
              // Boat did not answer, or answered a server error: its code and its message, redacted.
              boat:
                mode === "transport-failed"
                  ? { kind: "no-answer", retryable: true, operation }
                  : {
                      kind: "no-answer",
                      retryable: true,
                      operation,
                      code: "provider_error",
                      message: "[REDACTED_AUTH]",
                      status: 503,
                    },
              step: "install-recipe",
            };
            yield* Effect.promise(() =>
              expect(processWorkspaceBuildJob(s.options(job.id))).rejects.toMatchObject({
                _tag: "WorkspaceBuildJobProcessingError",
                message: expect.stringContaining(JSON.stringify(providerFailure)),
                cause: { _tag: "NativeCatalogError", providerFailure },
              }),
            );
            const stored = yield* s.jobs.getJobById(job.id);
            expect(stored?.status).toBe("failed");
            expect(stored?.errorMessage).toContain(JSON.stringify(providerFailure));
            expect(JSON.stringify(stored)).not.toContain("private-token");
            expect(s.launches).toEqual([]);
            expect(s.fixture.deleted()).toBe(true);
            expect(s.fixture.posts()).toBe(0);
          }),
        );
      }),
  );

  it.live(
    "records exhausted native build recovery as failed jobs and runtimes instead of starting forever",
    () =>
      Effect.gen(function* () {
        yield* onIsolatedDatabase((url) =>
          Effect.gen(function* () {
            const s = yield* Effect.promise(() =>
              setup(undefined, undefined, url, "command-failed"),
            );
            for (let attempt = 1; attempt <= 3; attempt++) {
              const job = yield* Effect.promise(() => s.enqueue());
              const code =
                attempt === 3 ? "publication-build-attempts-exhausted" : "mechanism-failed";
              yield* Effect.promise(() =>
                expect(processWorkspaceBuildJob(s.options(job.id))).rejects.toMatchObject({
                  errorCode: code,
                }),
              );
              expect(yield* s.jobs.getJobById(job.id)).toMatchObject({
                status: "failed",
                errorCode: code,
              });
              expect(yield* s.instances.getRuntimeInstanceByRunId(job.runId)).toMatchObject({
                status: "failed",
                errorCode: code,
              });
              if (attempt === 3) {
                const stored = yield* s.jobs.getJobById(job.id);
                expect(stored?.errorMessage).toContain("failed twice");
                expect(stored?.errorMessage).toContain("native-guest-command-failed");
              }
            }
            expect(s.fixture.mutations.filter((m) => m === "POST /api/v1/sandboxes")).toHaveLength(
              2,
            );
            expect(s.launches).toEqual([]);
          }),
        );
      }),
  );

  it.live(
    "launches a repository-created UUID attempt through the real build job and reloads its consumer",
    () =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(() => setup());
        const job = yield* Effect.promise(() => s.enqueue());
        expect(job.runId).toMatch(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
        expect((yield* s.attempts.getAttemptById(job.runId))?.ownerUserId).toBe(s.owner);
        const publication = yield* Effect.promise(() =>
          processWorkspaceBuildJob(s.options(job.id)),
        );
        expect(publication?.kind).toBe("boat-native");
        expect(s.launchInputs).toMatchObject([{ runId: job.runId }]);
        expect(yield* s.instances.getRuntimeInstanceByRunId(job.runId)).toMatchObject({
          runId: job.runId,
          status: "ready",
          publicationId: publication?.publicationId,
        });
        expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
          { state: "pending", publicationId: publication?.publicationId },
        ]);
        expect(
          yield* s.catalog.acquire({
            spec: s.spec,
            scope: job.scope,
            consumer: job.consumer(),
          }),
        ).toEqual(publication);
        expect(s.fixture.posts()).toBe(1);
      }),
  );
  it.live(
    "refuses Boat on a worker that did not register it with the generic unregistered-runtime refusal",
    () =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(() => setup());
        const job = yield* Effect.promise(() => s.enqueue());
        const { runtimes, ...rest } = s.options(job.id);
        yield* Effect.promise(() =>
          expect(
            processWorkspaceBuildJob({
              ...rest,
              runtimes: runtimes.filter((runtime) => runtime.adapter.id !== "boat"),
            }),
          ).rejects.toMatchObject({ errorCode: "unsupported-runtime" }),
        );
        expect(s.fixture.posts()).toBe(0);
        expect(s.launches).toHaveLength(0);
        expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([]);
      }),
  );

  it.live("recovers a queued scoped job whose broker wakeup was lost", () =>
    Effect.gen(function* () {
      yield* onEmptyQueue((url) =>
        Effect.gen(function* () {
          const s = yield* Effect.promise(() => setup(undefined, undefined, url));
          const domainId = `rdm:${randomUUID()}`;
          yield* seedImageScope(s.db, domainId, s.owner);
          const scope = { kind: "resource-domain", domainId } as const;
          const home = { path: "/home/m4lice000", uid: 40001, gid: 40000 };
          const accountId = `cacc_${randomUUID()}`;
          const payload = JSON.stringify({ token: "gho_FAKE_boat_queue" });
          const cipher: CredentialCipherService = {
            encrypt: (plaintext) =>
              Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "test" }),
            decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
          };
          yield* s.accounts.createConnectedAccount({
            id: accountId,
            ownerUserId: s.owner,
            provider: "github",
            name: "queue",
            kind: "oauth-token",
            encryptedPayload: `sealed:${payload}`,
            encryptionKeyId: "test",
            payloadSha256: sha256Hex(payload),
            metadata: {},
          });
          // The fixture's spec is shared by the steps below, so the test writes the home into it.
          const runtime: Types.Mutable<typeof s.spec.runtime> = s.spec.runtime;
          runtime.credentialsHome = home;
          runtime.credentialRefs = [{ provider: "github", ref: `connected-account:${accountId}` }];
          const later = yield* Effect.promise(() =>
            s.enqueue(scope, new Date(Date.now() + 3600000)),
          );
          const job = yield* Effect.promise(() => s.enqueue(scope));
          const next = yield* Effect.promise(() => s.enqueue(scope));
          const workspaceId = `wks_${randomUUID()}`;
          const binds = [{ mountPath: "/workspace", subpath: "retained" }];
          yield* s.workspaces.createWorkspace({
            id: workspaceId,
            name: "queue",
            ownerUserId: s.owner,
          });
          yield* s.workspaces.linkWorkspaceAttempt({ workspaceId, attemptId: job.runId });
          yield* s.workspaces.setWorkspaceBinds({ id: workspaceId, binds });
          expect(
            yield* Effect.promise(() =>
              reapStaleWorkspaceBuildJobs({
                ...s.options(job.id),
                maxReapsPerTick: 1,
                credentialCipher: cipher,
              }),
            ),
          ).toBe(1);
          expect(s.launches).toHaveLength(1);
          expect(s.launchInputs[0]).toMatchObject({
            workspaceId,
            binds,
            credentialFiles: [
              {
                path: home.path,
                home: { uid: home.uid, gid: home.gid, providers: ["github"] },
              },
            ],
          });
          expect(yield* s.homes.listByRunId(job.runId)).toEqual([
            expect.objectContaining({ home: home.path, onBehalfOfUserId: s.owner }),
          ]);
          expect(
            (yield* s.placements.state({ runId: job.runId, home: home.path })).placements,
          ).toEqual([expect.objectContaining({ accountId, provider: "github", state: "ready" })]);
          expect((yield* s.jobs.getJobById(job.id))?.status).toBe("succeeded");
          expect((yield* s.jobs.getJobById(later.id))?.status).toBe("queued");
          expect((yield* s.jobs.getJobById(next.id))?.status).toBe("queued");
          expect((yield* s.instances.getRuntimeInstanceByRunId(job.runId))?.status).toBe("ready");
        }),
      );
    }),
  );

  it.live(
    "waits under the same two bindings, builds once, and persists exact native artifacts across restart",
    () =>
      Effect.gen(function* () {
        const entered = Promise.withResolvers<void>(),
          release = Promise.withResolvers<void>();
        const s = yield* Effect.promise(() =>
          setup(undefined, async () => {
            entered.resolve();
            await release.promise;
          }),
        );
        const a = yield* Effect.promise(() => s.enqueue()),
          b = yield* Effect.promise(() => s.enqueue());
        const pending = Promise.withResolvers<void>();
        const artifacts = {
          ...s.catalog,
          acquire: (input: Parameters<typeof s.catalog.acquire>[0]) =>
            s.catalog.acquire(input).pipe(
              Effect.tapError((error) =>
                Effect.sync(() => {
                  if (error instanceof NativeCatalogError && error.code === "publication-pending")
                    pending.resolve();
                }),
              ),
            ),
        };
        const run = (id: string) =>
          processWorkspaceBuildJob({
            ...s.options(id),
            runtimes: [{ kind: "boat-native", artifacts, adapter: s.adapter }],
          });
        const first = run(a.id);
        yield* Effect.promise(() => entered.promise);
        const second = run(b.id);
        yield* Effect.promise(() => pending.promise);
        const pinsBefore = yield* nativeConsumerRows(s.db, b.runId);
        expect(pinsBefore).toHaveLength(1);
        expect(s.launches).toHaveLength(0);
        release.resolve();
        const [pa, pb] = yield* Effect.promise(() => Promise.all([first, second]));
        expect(pa?.kind).toBe("boat-native");
        expect(pb).toEqual(pa);
        expect(s.fixture.posts()).toBe(1);
        expect(s.launches).toEqual([pa, pa]);
        const job = yield* s.jobs.getJobById(a.id);
        const instance = yield* s.instances.getRuntimeInstanceByRunId(a.runId);
        expect(job?.publication).toEqual(pa);
        expect(instance?.publication).toEqual(pa);
        expect(instance?.imageScope).toEqual(a.scope);
        expect(job?.resultPayload?.artifacts[0]?.kind).toBe("boat-native-snapshot");
        expect(job?.publishedDigest).toBeNull();
        expect(resolveWorkspacePublishedImage(job)).toBeUndefined();
        expect(
          Schema.decodeUnknownSync(publicPublicationSchema)(resolveWorkspacePublication(job)),
        ).toMatchObject({ kind: "boat-native", publicationId: pa?.publicationId });
        const restarted = yield* s.catalog.acquire({
          spec: s.spec,
          scope: a.scope,
          consumer: a.consumer(),
        });
        expect(restarted).toEqual(pa);
        expect(s.fixture.posts()).toBe(1);
        expect(yield* nativeConsumerRows(s.db, a.runId)).toEqual([
          { state: "pending", publicationId: pa?.publicationId },
        ]);
        expect(yield* nativeConsumerRows(s.db, b.runId)).toEqual(pinsBefore);
        expect((yield* s.jobs.getJobById(b.id))?.attemptCount).toBe(1);
        expect(yield* s.jobs.listPublishedImages()).not.toContainEqual(
          expect.objectContaining({ jobId: a.id }),
        );
      }),
  );

  it.live(
    "revalidates revoked domain membership after the build, retaining the exact pin without launch",
    () =>
      Effect.gen(function* () {
        let revoke = noop;
        const s = yield* Effect.promise(() => setup(() => revoke()));
        const domainId = `rdm:${randomUUID()}`;
        yield* seedImageScope(s.db, domainId, s.owner);
        revoke = async () => {
          await Effect.runPromise(revokeImageScope(s.db, domainId));
        };
        const job = yield* Effect.promise(() => s.enqueue({ kind: "resource-domain", domainId }));
        yield* Effect.promise(() =>
          expect(processWorkspaceBuildJob(s.options(job.id))).rejects.toMatchObject({
            errorCode: "image-scope-unavailable",
          }),
        );
        expect(s.launches).toHaveLength(0);
        expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
          expect.objectContaining({ state: "pending" }),
        ]);
        expect((yield* s.jobs.getJobById(job.id))?.status).toBe("failed");
      }),
  );

  it.live("does not commit or launch after a job claim changes during native preparation", () =>
    Effect.gen(function* () {
      let takeover = noop;
      const s = yield* Effect.promise(() => setup(() => takeover()));
      const job = yield* Effect.promise(() => s.enqueue());
      takeover = async () => {
        await Effect.runPromise(takeWorkspaceJobClaim(s.db, job.id));
      };
      expect(yield* Effect.promise(() => processWorkspaceBuildJob(s.options(job.id)))).toBeNull();
      expect(s.launches).toHaveLength(0);
      expect((yield* s.jobs.getJobById(job.id))?.status).toBe("running");
      expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
        expect.objectContaining({ state: "pending" }),
      ]);
    }),
  );

  it.live("rechecks scope after launch material staging before admitting an executor", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(() => setup());
      const domainId = `rdm:${randomUUID()}`;
      yield* seedImageScope(s.db, domainId, s.owner);
      const job = yield* Effect.promise(() => s.enqueue({ kind: "resource-domain", domainId }));
      const options = s.options(job.id);
      yield* Effect.promise(() =>
        expect(
          processWorkspaceBuildJob({
            ...options,
            launchMaterialStager: {
              ...options.launchMaterialStager,
              stage: async () => {
                await Effect.runPromise(revokeImageScope(s.db, domainId));
                return {};
              },
            },
          }),
        ).rejects.toMatchObject({ errorCode: "image-scope-unavailable" }),
      );
      expect(s.launches).toHaveLength(0);
      expect((yield* s.jobs.getJobById(job.id))?.publication?.kind).toBe("boat-native");
      expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
        expect.objectContaining({ state: "pending" }),
      ]);
    }),
  );

  it.live("does not launch after ownership changes during launch material staging", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(() => setup());
      const job = yield* Effect.promise(() => s.enqueue());
      const options = s.options(job.id);
      yield* Effect.promise(() =>
        expect(
          processWorkspaceBuildJob({
            ...options,
            launchMaterialStager: {
              ...options.launchMaterialStager,
              stage: async () => {
                await Effect.runPromise(
                  s.instances.upsertRuntimeInstance({
                    runId: job.runId,
                    status: "pending",
                    launchOwner: "successor",
                    launchLeaseMs: 60000,
                  }),
                );
                return {};
              },
            },
          }),
        ).rejects.toMatchObject({ message: expect.stringContaining("The launch was abandoned") }),
      );
      expect(s.launches).toHaveLength(0);
      expect((yield* s.instances.getRuntimeInstanceByRunId(job.runId))?.launchOwner).toBe(
        "successor",
      );
      expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
        expect.objectContaining({ state: "pending" }),
      ]);
    }),
  );

  it.live("keeps committed publication success and its pin when the success reply is lost", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(() => setup());
      const job = yield* Effect.promise(() => s.enqueue());
      const lost = {
        ...s.jobStates,
        markJobSucceeded: (input: Parameters<typeof s.jobStates.markJobSucceeded>[0]) =>
          s.jobStates.markJobSucceeded(input).pipe(
            Effect.andThen(
              Effect.fail(
                new WorkspaceBuildJobRepoUnexpectedError({
                  operation: "markJobSucceeded",
                  message: "lost committed reply",
                  cause: new Error("local fault"),
                }),
              ),
            ),
          ),
      };
      const layer = Layer.mergeAll(
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
        Layer.succeed(WorkspaceBuildJobRepo, s.jobs),
        Layer.succeed(WorkspaceBuildJobStateRepo, lost),
      ).pipe(Layer.provide(Layer.succeed(SealantDB, s.db)));
      const { GitHubInstallationRepoLayer, GitHubInstallationRepositoryCacheRepoLayer } =
        yield* Effect.promise(() => import("@sealant/db"));
      const context = Layer.mergeAll(
        layer,
        WorkspaceAttemptRepoLayer.layer,
        GitHubInstallationRepoLayer.layer,
        GitHubInstallationRepositoryCacheRepoLayer.layer,
        ConnectedAccountRepoLayer.layer,
        ConnectedAccountSyncRepoLayer.layer,
        ConnectedAccountBindingRepoLayer.layer,
        ResourceDomainRepoLayer.layer,
        WorkspaceRepoLayer.layer,
        WorkspaceCaptureDrainRepoLayer.layer,
        WorkspaceEgressRepoLayer.layer,
        WorkspaceCredentialHomeRepoLayer.layer,
        CredentialPlacementRepoLayer.layer,
      ).pipe(Layer.provide(Layer.succeed(SealantDB, s.db)));
      expect(
        yield* Effect.flip(
          processWorkspaceBuildJobEffect(s.options(job.id)).pipe(Effect.provide(context)),
        ),
      ).toMatchObject({ message: expect.stringContaining("lost committed reply") });
      const saved = yield* s.jobs.getJobById(job.id);
      expect(saved?.status).toBe("succeeded");
      expect(s.launches).toHaveLength(0);
      expect(
        yield* s.catalog.acquire({ spec: s.spec, scope: job.scope, consumer: job.consumer() }),
      ).toEqual(saved?.publication);
      expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
        { state: "pending", publicationId: saved?.publicationId },
      ]);
    }),
  );

  it.live(
    "inspects the native recipe through its owner without reserving or invoking a provider",
    () =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(() => setup());
        const inspected = yield* Effect.flatMap(BoatImageInspection, (inspector) =>
          inspector.plan(s.spec),
        ).pipe(
          Effect.provide(
            BoatImageInspectionLayer.layer.pipe(
              Layer.provide(Layer.succeed(BoatInspectionBundle, s.fixture.bundle)),
            ),
          ),
        );
        const planned = yield* Effect.promise(() => s.fixture.builder.plan(s.spec));
        if (!planned.ok) throw planned.error;
        expect(inspected.planHash).toBe(planned.value.recipeHash);
        expect(s.fixture.mutations).toEqual([]);
      }),
  );

  it.live.each(["provider", "command", "agent", "resources"])(
    "keeps exact publication identity and its pin after an uncertain allocated launch: %s",
    (failure) =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(() => setup());
        const job = yield* Effect.promise(() => s.enqueue());
        const adapter: RuntimeAdapter<NativePublication> = {
          ...s.adapter,
          launch: (_input, hooks) =>
            Effect.gen(function* () {
              const identity = {
                adapter: "boat" as const,
                resourceId: "uncertain-allocation",
                reference: "uncertain-allocation",
              };
              if (hooks?.onStarted !== undefined)
                yield* hooks.onStarted(identity).pipe(Effect.mapError(runtimeAdapterError));
              return yield* adapterFail(
                new LaunchRetainedError(
                  identity,
                  new BoatAdapterError({
                    code: "launch-held",
                    diagnostic: boatLaunchDiagnostic(
                      failure === "command"
                        ? new BoatExecutionError({
                            code: "transport-unavailable",
                            diagnostic: {
                              step: "bind-exchange",
                              errorClass: "BoatExecutionError",
                              command: {
                                exitCode: 1,
                                timedOut: false,
                                stdoutTail: "token=private-launch-credential",
                                stderrTail:
                                  "Bearer private-launch-credential\nValueError: outer-owner-required",
                              },
                            },
                          })
                        : failure === "agent"
                          ? new BoatExecutionError({
                              code: "agent-not-ready",
                              diagnostic: {
                                step: "agent-request",
                                errorClass: "BoatExecutionError",
                                provider: {
                                  operation: "agent-health",
                                  status: 503,
                                  causeClass: null,
                                },
                                agent: {
                                  pathClass: "/sealant/health",
                                  responseTail: "token=private-launch-credential agent-unavailable",
                                },
                              },
                            })
                          : failure === "resources"
                            ? new BoatResourcesError({
                                code: "unavailable",
                                diagnostic: {
                                  step: "readiness",
                                  errorClass: "BoatTunnelError",
                                  code: "gateway-unavailable",
                                  resourceOperation: "configure-gateway",
                                },
                              })
                            : new BoatApiError({
                                operation: "execute",
                                status: 503,
                                code: "transport_error",
                                cause: new Error("Bearer private-launch-credential", {
                                  cause: { code: "UND_ERR_SOCKET" },
                                }),
                              }),
                      "read-boot-id",
                    ),
                  }),
                ),
              );
            }),
        };
        yield* Effect.promise(() =>
          expect(
            processWorkspaceBuildJob({
              ...s.options(job.id),
              runtimes: [{ kind: "boat-native", artifacts: s.catalog, adapter }],
            }),
          ).rejects.toMatchObject({ errorCode: "launch-retained" }),
        );
        const saved = yield* s.jobs.getJobById(job.id);
        expect(saved?.status).toBe("succeeded");
        const failedRuntime = yield* s.instances.getRuntimeInstanceByRunId(job.runId);
        expect(failedRuntime).toMatchObject({ status: "failed", errorCode: "launch-retained" });
        expect(failedRuntime?.errorMessage).toMatch(
          failure === "provider"
            ? /read-boot-id.*BoatApiError.*execute.*503.*UND_ERR_SOCKET/
            : failure === "command"
              ? /bind-exchange.*BoatExecutionError.*exitCode.*stderrTail.*outer-owner-required/
              : failure === "agent"
                ? /agent-request.*BoatExecutionError.*agent-health.*503.*agent-unavailable/
                : /readiness.*BoatTunnelError.*gateway-unavailable.*configure-gateway/,
        );
        if (failure === "command") expect(failedRuntime?.errorMessage).toContain("REDACTED");
        expect(failedRuntime?.errorMessage).not.toContain("private-launch-credential");
        expect((yield* s.instances.getRuntimeInstanceByRunId(job.runId))?.publication).toEqual(
          saved?.publication,
        );
        expect(yield* nativeConsumerRows(s.db, job.runId)).toEqual([
          { state: "pending", publicationId: saved?.publicationId },
        ]);
      }),
  );

  it.live(
    "parses legacy OCI and MicroVM jobs and preserves tagged MicroVM history without OCI columns",
    () =>
      Effect.gen(function* () {
        const s = yield* Effect.promise(() => setup());
        const hash = "b".repeat(64);
        for (const kind of ["oci", "microvm", "tagged-microvm"] as const) {
          const job = yield* Effect.promise(() => s.enqueue());
          const claim = yield* s.jobStates.claimJobById({
            id: job.id,
            workerId: "legacy",
            leaseDurationMs: 60000,
          });
          if (!claim) throw new Error("missing claim");
          const reference = "arn:aws:lambda:eu-central-1:123456789012:microvm-image:legacy:1.0";
          yield* s.jobStates.markJobSucceeded({
            id: job.id,
            claim: { workerId: "legacy", attemptCount: claim.attemptCount },
            builderId: "test",
            ...(kind === "tagged-microvm"
              ? {
                  publication: {
                    kind: "microvm" as const,
                    publicationId: job.id,
                    image: {
                      imageArn: reference.slice(0, reference.lastIndexOf(":")),
                      imageVersion: "1.0",
                      planHash: hash,
                    },
                    evidence: { planHash: hash },
                  },
                }
              : {
                  publishedReference: kind === "oci" ? "legacy:test" : reference,
                  publishedDigestReference: kind === "oci" ? `legacy@sha256:${hash}` : reference,
                  publishedDigest: `sha256:${hash}`,
                }),
          });
          const saved = yield* s.jobs.getJobById(job.id);
          expect(saved?.publication?.kind).toBe(kind === "oci" ? "oci" : "microvm");
          expect(
            (yield* s.jobs.listPublishedImages()).find((image) => image.jobId === job.id)
              ?.publication,
          ).toEqual(saved?.publication);
          if (kind === "tagged-microvm") expect(saved?.publishedDigest).toBeNull();
          yield* s.instances.upsertRuntimeInstance({
            runId: job.runId,
            status: "pending",
            reference: "legacy-executor",
          });
          expect((yield* s.instances.getRuntimeInstanceByRunId(job.runId))?.publication).toBeNull();
        }
      }),
  );

  it.live("refuses replacement bindings and malformed serialized jobs and runtime rows", () =>
    Effect.gen(function* () {
      const s = yield* Effect.promise(() => setup());
      const job = yield* Effect.promise(() => s.enqueue());
      const publication = yield* Effect.promise(() => processWorkspaceBuildJob(s.options(job.id)));
      if (publication?.kind !== "boat-native") throw new Error("missing native publication");
      expect(
        yield* Effect.flip(
          s.instances.upsertRuntimeInstance({
            runId: job.runId,
            status: "pending",
            publication: { ...publication, publicationId: randomUUID() },
          }),
        ),
      ).toBeDefined();
      expect(
        yield* Effect.flip(
          s.instances.upsertRuntimeInstance({
            runId: job.runId,
            status: "pending",
            imageScope: { kind: "owner", ownerUserId: "different-owner" },
          }),
        ),
      ).toBeDefined();
      expect((yield* s.instances.getRuntimeInstanceByRunId(job.runId))?.publication).toEqual(
        publication,
      );
      yield* corruptWorkspacePublication(s.db, "runtime", job.runId, { kind: "boat-native" });
      expect(yield* Effect.flip(s.instances.getRuntimeInstanceByRunId(job.runId))).toMatchObject({
        _tag: "WorkspaceRuntimeInstanceRepoUnexpectedError",
      });
      yield* corruptWorkspacePublication(s.db, "runtime", job.runId, publication);
      yield* corruptWorkspacePublication(s.db, "job", job.id, {
        kind: "oci",
        image: { digest: "native-recipe" },
      });
      expect(yield* Effect.flip(s.jobs.getJobById(job.id))).toMatchObject({
        _tag: "WorkspaceBuildJobRepoUnexpectedError",
      });
      yield* corruptWorkspacePublication(s.db, "job", job.id, publication);
    }),
  );
});
