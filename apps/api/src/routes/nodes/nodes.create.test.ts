import { EventEmitter } from "node:events";

import { describe, expect, it } from "@effect/vitest";
/**
 * Workspace creation tests for `nodeId` / `paired-node` admission:
 * - fail-closed 404 on missing, revoked, or foreign owner's compute node
 * - fail-closed 422 when `host-vm` / `requireVmIsolation` is requested on a Docker-only node or
 *   a freshly reconnected live node with `capabilities: null` (never falling back to stale DB caps)
 * - top-level `runtime` + `nodeId` decoded through the real HTTP `POST /v1/workspaces` contract
 * - 400 on conflicting `nodeId` / runtime combinations
 * - queues a `paired-node` build job with `runtime.nodeId` for a valid owned node
 */
import {
  ControlPlaneAPI,
  type CreateWorkspaceRequest,
  WorkspaceBadRequestError,
  WorkspaceNotFoundError,
  WorkspaceRuntimeRequirementUnsupportedError,
} from "@sealant/api-contracts";
import { CredentialCipherLayer } from "@sealant/credentials";
import {
  BoatAccountRemovalRepo,
  BoatAccountRepo,
  BoatInstallRepo,
  BoatObjectWalletRepo,
  BoatWalletRepo,
  ComputeNodesRepo,
  ComputeNodesRepoMemory,
  ConnectedAccountBindingRepo,
  ConnectedAccountRepo,
  ConnectedAccountSyncRepo,
  ControlPlaneEventBusLayer,
  DatabaseTransaction,
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  ProfileRepo,
  ResourceDomainRepo,
  UserRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceBuildJobStateRepo,
  WorkspaceCaptureDeletionRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureRecoveryRepo,
  WorkspaceCreateReservationRepo,
  WorkspaceEgressRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceAttemptRepoService,
  type WorkspaceBuildJobRepoService,
  type WorkspaceRepoService,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import { GitHubSourceIntegrationService } from "@sealant/source-integrations";
import {
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssHub,
  NodeWssHubLayer,
  type NodeSocket,
} from "@sealant/workspaces";
import { Duration, Effect, Layer, Result } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiGroup } from "effect/http-api";

import { testApiEnv } from "../../config/api-env.fixture.js";
import { BoatSettingsLayer } from "../../services/boat-availability.js";
import { WorkspaceBuildJobPublisherService } from "../../services/control-plane-capabilities/service.js";
import {
  admitEveryOwner,
  CurrentPrincipal,
  RequestOwnerAdmission,
} from "../../services/service-principals.js";
import { RequestBudgetLayer } from "../request-budget.js";
import { RequestRefusalLayer } from "../request-refusal.js";
import { createWorkspace } from "../workspaces/workspaces.create.js";

class IdleNodeSocket extends EventEmitter implements NodeSocket {
  bufferedAmount = 0;
  readyState = 1;
  send(_data: Uint8Array, cb?: (error?: Error | null) => void): void {
    cb?.(null);
  }
  ping(): void {}
  close(code = 1000, reason = ""): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close", code, Buffer.from(reason));
  }
  terminate(): void {
    this.close(1006, "terminated");
  }
}

const makeSpec = (overrides?: Readonly<Record<string, unknown>>) => ({
  version: "1",
  sources: {
    workspace: {
      kind: "git",
      provider: "generic",
      url: "https://example.test/repo.git",
    },
  },
  harness: { id: "claude-code" },
  customization: { enableSealantd: true },
  target: {
    os: { family: "ubuntu", mode: "prefer" },
    runtime: { family: "auto", mode: "prefer" },
  },
  lifecycle: {
    startup: { foreground: { kind: "command", run: "sleep infinity", shell: "bash" } },
  },
  ...overrides,
});

const makeCreatePayload = (
  ownerUserId: string,
  overrides?: Partial<CreateWorkspaceRequest>,
): CreateWorkspaceRequest => ({
  ownerUserId,
  registryId: "local",
  repository: "test-repo",
  tag: "v1",
  spec: makeSpec(),
  ...overrides,
});

const makeCreateTestLayer = (recordedJobs: Array<unknown>) => {
  const backing = Layer.mergeAll(
    ComputeNodesRepoMemory.layerMemory,
    ControlPlaneEventBusLayer.layerMemory,
  );
  const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(backing));
  const hubLayer = NodeWssHubLayer.layerNoDeps.pipe(Layer.provide(backing));
  const envLayer = testApiEnv({ REGISTRY_NAME: "local" });

  return Layer.mergeAll(
    envLayer,
    BoatSettingsLayer.pipe(Layer.provide(envLayer)),
    CredentialCipherLayer.layerUnconfigured,
    backing,
    pairingLayer,
    hubLayer,
    Layer.mock(ConnectedAccountRepo, {}),
    Layer.mock(ConnectedAccountSyncRepo, {}),
    Layer.mock(ConnectedAccountBindingRepo, {}),
    Layer.mock(BoatAccountRepo, {}),
    Layer.mock(BoatAccountRemovalRepo, {}),
    Layer.mock(BoatWalletRepo, {}),
    Layer.mock(BoatObjectWalletRepo, {}),
    Layer.mock(BoatInstallRepo, {}),
    Layer.mock(GitHubInstallationRepo, {}),
    Layer.mock(GitHubInstallationRepositoryCacheRepo, {}),
    Layer.mock(GitHubSourceIntegrationService, {
      isConfigured: () => false,
      isWebhookVerificationConfigured: () => false,
      verifyWebhookSignature: () => false,
    }),
    Layer.mock(ProfileRepo, {}),
    Layer.mock(UserRepo, {}),
    Layer.mock(ResourceDomainRepo, {}),
    Layer.mock(WorkspaceCaptureDrainRepo, {}),
    Layer.mock(WorkspaceCaptureObservationRepo, {}),
    Layer.mock(WorkspaceCaptureDeletionRepo, {}),
    Layer.mock(WorkspaceCaptureRecoveryRepo, {}),
    Layer.mock(WorkspaceRuntimeInstanceRepo, {}),
    Layer.mock(WorkspaceRuntimeLaunchRepo, {}),
    Layer.mock(WorkspaceRuntimeRemainsRepo, {}),
    Layer.mock(WorkspaceCreateReservationRepo, {}),
    Layer.mock(WorkspaceBuildJobStateRepo, {}),
    Layer.mock(WorkspaceEgressRepo, {
      putPolicy: (input) =>
        Effect.succeed({
          workspaceId: input.workspaceId,
          networkPolicy: input.networkPolicy ?? null,
          brokeredSecrets: input.brokeredSecrets,
          brokeredValuesSealed: input.brokeredValuesSealed ?? null,
          encryptionKeyId: input.encryptionKeyId ?? null,
          policyRevision: 1,
          revocationWatermark: 0,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
    }),
    Layer.succeed(DatabaseTransaction, {
      run: <A, E, R>(effect: Effect.Effect<A, E, R>) => effect,
    }),
    Layer.succeed(WorkspaceBuildJobPublisherService, {
      publishRequested: () => Effect.succeed("msg_1"),
    }),
    Layer.mock(WorkspaceRepo, {
      listWorkspaces: () => Effect.succeed([]),
      createWorkspace: (input) =>
        Effect.succeed({
          id: input.id,
          name: input.name,
          ownerUserId: input.ownerUserId,
          repositoryId: input.repositoryId ?? null,
          requestedByUserId: input.requestedByUserId ?? null,
          status: input.status ?? "queued",
          latestRunId: null,
          expiresAt: input.expiresAt ?? null,
          idempotencyKey: input.idempotencyKey ?? null,
          sshUser: input.sshUser ?? null,
          archivedAt: null,
          binds: [],
          profileRevisionId: null,
          repositoryProfileRevisionId: null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
      linkWorkspaceAttempt: (input) =>
        Effect.succeed({
          workspaceId: input.workspaceId,
          runId: input.attemptId,
          relation: "launch" as const,
          linkedAt: new Date(0),
        }),
    } satisfies Partial<WorkspaceRepoService>),
    Layer.mock(WorkspaceAttemptRepo, {
      createQueuedAttempt: (input) =>
        Effect.succeed({
          id: input.id,
          ownerUserId: input.ownerUserId,
          repositoryId: input.repositoryId ?? null,
          repositoryProfileRevisionId: null,
          profileRevisionId: null,
          status: "queued" as const,
          triggerType: "api" as const,
          triggerRef: null,
          requestedByUserId: input.requestedByUserId ?? null,
          retryOfRunId: null,
          cancelReason: null,
          queuedAt: new Date(0),
          startedAt: null,
          finishedAt: null,
          durationMs: null,
          launchId: input.launchId ?? null,
          controlScope: input.controlScope ?? null,
          createdAt: new Date(0),
          updatedAt: new Date(0),
        }),
      setAttemptSnapshot: (input) =>
        Effect.succeed({
          runId: input.runId,
          specPayload: input.specPayload,
          blueprintPayload: input.specPayload,
          resolvedSpecPayload: input.specPayload,
          userSpecPayload: input.specPayload,
          profileConfigSnapshot: null,
          repositoryProfileConfigSnapshot: null,
          createdAt: new Date(0),
        }),
    } satisfies Partial<WorkspaceAttemptRepoService>),
    Layer.mock(WorkspaceBuildJobRepo, {
      insertQueuedJob: (input) =>
        Effect.sync(() => {
          recordedJobs.push(input.requestPayload);
          return {
            id: input.id,
            runId: input.runId ?? null,
            status: "queued" as const,
            registryId: input.registryId,
            repository: input.repository,
            tag: input.tag,
            imageScope: input.imageScope ?? null,
            publicationId: null,
            publication: null,
            requestPayload: input.requestPayload,
            secretEnvSealed: null,
            idempotencyKey: null,
            attemptCount: 0,
            maxAttempts: 3,
            availableAt: new Date(0),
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
            createdAt: new Date(0),
            updatedAt: new Date(0),
          };
        }),
    } satisfies Partial<WorkspaceBuildJobRepoService>),
  );
};

describe("createWorkspace with paired compute nodeId", () => {
  it.live(
    "enforces owner-scoped nodeId admission, refuses missing host-vm, and queues owned creates",
    () => {
      const recordedJobs: Array<unknown> = [];
      return Effect.scoped(
        Effect.gen(function* () {
          const pairing = yield* NodePairingService;
          const minted = yield* pairing.createPairing({
            ownerUserId: "usr_alice",
            name: "alice-pc",
          });
          const exchanged = yield* pairing.exchangePairing({ code: minted.code });
          const aliceNodeId = exchanged.node.id;

          // 1. Missing nodeId for paired-node runtime -> 400.
          const missingNodeId = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                spec: makeSpec({
                  target: {
                    os: { family: "ubuntu", mode: "prefer" },
                    runtime: { family: "paired-node", mode: "require" },
                  },
                }),
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(missingNodeId)).toBe(true);
          if (Result.isFailure(missingNodeId)) {
            expect(missingNodeId.failure).toBeInstanceOf(WorkspaceBadRequestError);
          }

          // 2. Conflicting non-node runtime family with nodeId (e.g. boat) -> 400.
          const badRuntime = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                nodeId: aliceNodeId,
                spec: makeSpec({
                  target: {
                    os: { family: "ubuntu", mode: "prefer" },
                    runtime: { family: "boat", mode: "require" },
                  },
                }),
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(badRuntime)).toBe(true);
          if (Result.isFailure(badRuntime)) {
            expect(badRuntime.failure).toBeInstanceOf(WorkspaceBadRequestError);
          }

          // 2b. ADR 0030 syntax: { nodeId, target.runtime.family: "docker" } lowers to paired-node + nodeRuntime: "docker".
          const dockerNodeCreate = yield* createWorkspace({
            payload: makeCreatePayload("usr_alice", {
              nodeId: aliceNodeId,
              spec: makeSpec({
                target: {
                  os: { family: "ubuntu", mode: "prefer" },
                  runtime: { family: "docker", mode: "require" },
                },
              }),
            }),
            headers: {},
          });
          expect(dockerNodeCreate.status).toBe("queued");
          expect(recordedJobs).toHaveLength(1);
          expect(recordedJobs[0]).toMatchObject({
            target: { runtime: { family: "paired-node", mode: "require" } },
            runtime: { nodeId: aliceNodeId, nodeRuntime: "docker" },
          });

          // 2c. host-vm on a never-connected node (capabilitiesJson === null) fails closed with 422.
          const unknownCapsVm = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                nodeId: aliceNodeId,
                spec: makeSpec({
                  target: {
                    os: { family: "ubuntu", mode: "prefer" },
                    runtime: { family: "host-vm", mode: "require" },
                  },
                }),
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(unknownCapsVm)).toBe(true);
          if (Result.isFailure(unknownCapsVm)) {
            expect(unknownCapsVm.failure).toBeInstanceOf(
              WorkspaceRuntimeRequirementUnsupportedError,
            );
          }

          // 3. Foreign owner (Bob) targeting Alice's node -> uniform 404.
          const bobCreate = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_bob", { nodeId: aliceNodeId }),
              headers: {},
            }),
          );
          expect(Result.isFailure(bobCreate)).toBe(true);
          if (Result.isFailure(bobCreate)) {
            expect(bobCreate.failure).toBeInstanceOf(WorkspaceNotFoundError);
          }

          // 4. Unknown node -> 404.
          const unknownNode = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", { nodeId: "node_does_not_exist" }),
              headers: {},
            }),
          );
          expect(Result.isFailure(unknownNode)).toBe(true);
          if (Result.isFailure(unknownNode)) {
            expect(unknownNode.failure).toBeInstanceOf(WorkspaceNotFoundError);
          }

          // 5. Alice creating on her own node succeeds and pins target.runtime + runtime.nodeId.
          const created = yield* createWorkspace({
            payload: makeCreatePayload("usr_alice", { nodeId: aliceNodeId }),
            headers: {},
          });
          expect(created.status).toBe("queued");
          expect(recordedJobs).toHaveLength(2);
          expect(recordedJobs[1]).toMatchObject({
            target: { runtime: { family: "paired-node", mode: "require" } },
            runtime: { nodeId: aliceNodeId },
          });

          // 6. Revoking Alice's node causes subsequent creates to fail closed with 404.
          yield* pairing.revokeNode({ nodeId: aliceNodeId, ownerUserId: "usr_alice" });
          const revokedCreate = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", { nodeId: aliceNodeId }),
              headers: {},
            }),
          );
          expect(Result.isFailure(revokedCreate)).toBe(true);
          if (Result.isFailure(revokedCreate)) {
            expect(revokedCreate.failure).toBeInstanceOf(WorkspaceNotFoundError);
          }
        }),
      ).pipe(Effect.provide(makeCreateTestLayer(recordedJobs)));
    },
  );

  it.live(
    "refuses host-vm / requireVmIsolation early with 422 when the paired node only supports docker",
    () => {
      const recordedJobs: Array<unknown> = [];
      return Effect.scoped(
        Effect.gen(function* () {
          const pairing = yield* NodePairingService;
          const repo = yield* ComputeNodesRepo;
          const minted = yield* pairing.createPairing({
            ownerUserId: "usr_alice",
            name: "docker-only-pc",
          });
          const exchanged = yield* pairing.exchangePairing({ code: minted.code });
          yield* repo.markNodeOnline({
            nodeId: exchanged.node.id,
            seenAt: new Date(),
            connectionId: "conn_1",
            capabilities: {
              runtimes: ["docker"],
              os: "linux",
              arch: "x86_64",
              cpuCount: 8,
              memoryBytes: 16 * 1024 ** 3,
              diskFreeBytes: 100 * 1024 ** 3,
              cachedImageDigests: [],
              nodeAgentVersion: "0.1.0",
            },
          });

          const refusedVm = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                nodeId: exchanged.node.id,
                spec: makeSpec({
                  runtime: { nodeRuntime: "host-vm" },
                }),
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(refusedVm)).toBe(true);
          if (Result.isFailure(refusedVm)) {
            expect(refusedVm.failure).toBeInstanceOf(WorkspaceRuntimeRequirementUnsupportedError);
          }

          // docker + requireVmIsolation is also refused with 422 even if host-vm were advertised.
          yield* repo.markNodeOnline({
            nodeId: exchanged.node.id,
            seenAt: new Date(),
            connectionId: "conn_2",
            capabilities: {
              runtimes: ["docker", "host-vm"],
              os: "linux",
              arch: "x86_64",
              cpuCount: 8,
              memoryBytes: 16 * 1024 ** 3,
              diskFreeBytes: 100 * 1024 ** 3,
              cachedImageDigests: [],
              nodeAgentVersion: "0.1.0",
            },
          });

          const refusedDockerWithVmIsolation = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                nodeId: exchanged.node.id,
                spec: makeSpec({
                  runtime: { nodeRuntime: "docker" },
                  networkPolicy: {
                    mode: "standard",
                    requireVmIsolation: true,
                    policyHash: "a".repeat(64),
                  },
                }),
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(refusedDockerWithVmIsolation)).toBe(true);
          if (Result.isFailure(refusedDockerWithVmIsolation)) {
            expect(refusedDockerWithVmIsolation.failure).toBeInstanceOf(
              WorkspaceRuntimeRequirementUnsupportedError,
            );
          }

          // host-vm via ADR 0030 target.runtime.family succeeds once node advertises host-vm.
          const allowedHostVm = yield* createWorkspace({
            payload: makeCreatePayload("usr_alice", {
              nodeId: exchanged.node.id,
              spec: makeSpec({
                target: {
                  os: { family: "ubuntu", mode: "prefer" },
                  runtime: { family: "host-vm", mode: "require" },
                },
              }),
            }),
            headers: {},
          });
          expect(allowedHostVm.status).toBe("queued");
          expect(recordedJobs).toHaveLength(1);
          expect(recordedJobs[0]).toMatchObject({
            target: { runtime: { family: "paired-node", mode: "require" } },
            runtime: { nodeId: exchanged.node.id, nodeRuntime: "host-vm" },
          });

          // Reconnect with a live connection whose capabilities are still null (pre-heartbeat):
          // MUST NOT fall back to the stale DB capabilities that previously listed host-vm!
          const hub = yield* NodeWssHub;
          const liveSocket = new IdleNodeSocket();
          yield* Effect.forkScoped(
            hub
              .attachConnection({
                nodeId: exchanged.node.id,
                ownerUserId: "usr_alice",
                organizationId: null,
                socket: liveSocket,
              })
              .pipe(logFailure("nodes.create test attachConnection failed")),
          );
          yield* Effect.sleep(Duration.millis(25));
          const liveSnap = yield* hub.connectionInfo(exchanged.node.id);
          expect(liveSnap?.capabilities).toBeNull();

          const refusedStaleFallback = yield* Effect.result(
            createWorkspace({
              payload: makeCreatePayload("usr_alice", {
                nodeId: exchanged.node.id,
                runtime: "host-vm",
              }),
              headers: {},
            }),
          );
          expect(Result.isFailure(refusedStaleFallback)).toBe(true);
          if (Result.isFailure(refusedStaleFallback)) {
            expect(refusedStaleFallback.failure).toBeInstanceOf(
              WorkspaceRuntimeRequirementUnsupportedError,
            );
          }
          liveSocket.close();
        }),
      ).pipe(Effect.provide(makeCreateTestLayer(recordedJobs)));
    },
  );

  it.live(
    "decodes top-level `runtime` + `nodeId` on raw HTTP POST /v1/workspaces and rejects conflicts",
    () => {
      const recordedJobs: Array<unknown> = [];
      return Effect.scoped(
        Effect.gen(function* () {
          const sharedRepo = yield* ComputeNodesRepoMemory.makeMemory;
          const sharedRepoLayer = Layer.succeed(ComputeNodesRepo, sharedRepo);
          const sharedPairing = yield* NodePairingServiceLayer.make.pipe(
            Effect.provideService(ComputeNodesRepo, sharedRepo),
          );
          const minted = yield* sharedPairing.createPairing({
            ownerUserId: "usr_alice",
            name: "http-node",
          });
          const exchanged = yield* sharedPairing.exchangePairing({ code: minted.code });
          const nodeId = exchanged.node.id;

          const base = makeCreateTestLayer(recordedJobs);
          const provides = Layer.mergeAll(
            base,
            sharedRepoLayer,
            Layer.succeed(NodePairingService, sharedPairing),
          );
          const createOnlyApi = HttpApi.make("testCreateWorkspaceApi").add(
            HttpApiGroup.make("workspaces").add(
              ControlPlaneAPI.groups.workspaces.endpoints.createWorkspace,
            ),
          );
          const createOnlyHandlers = HttpApiBuilder.group(createOnlyApi, "workspaces", (handlers) =>
            handlers.handle("createWorkspace", (input) => createWorkspace(input)),
          );
          const { handler, dispose } = HttpRouter.toWebHandler(
            HttpApiBuilder.layer(createOnlyApi).pipe(
              Layer.provide(createOnlyHandlers),
              Layer.provide(RequestRefusalLayer),
              Layer.provide(RequestBudgetLayer),
              HttpRouter.provideRequest(provides),
              Layer.provide(HttpServer.layerServices),
            ),
            {
              middleware: (app) =>
                app.pipe(
                  Effect.provideService(CurrentPrincipal, { kind: "service" }),
                  Effect.provideService(RequestOwnerAdmission, admitEveryOwner),
                ),
            },
          );
          yield* Effect.addFinalizer(() => Effect.promise(() => dispose()));

          // 1. Raw HTTP POST /v1/workspaces with top-level `{ nodeId, runtime: "docker" }` succeeds!
          const okRes = yield* Effect.promise(() =>
            handler(
              new Request("http://sealant.invalid/v1/workspaces", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  ownerUserId: "usr_alice",
                  registryId: "local",
                  repository: "test-repo",
                  tag: "v1",
                  nodeId,
                  runtime: "docker",
                  spec: makeSpec(),
                }),
              }),
            ),
          );
          expect(okRes.status).toBe(202);
          expect(recordedJobs).toHaveLength(1);
          expect(recordedJobs[0]).toMatchObject({
            target: { runtime: { family: "paired-node", mode: "require" } },
            runtime: { nodeId, nodeRuntime: "docker" },
          });

          // 2. Conflicting top-level `runtime: "docker"` + nested `spec.runtime.nodeRuntime: "host-vm"` -> 400.
          const conflictRes = yield* Effect.promise(() =>
            handler(
              new Request("http://sealant.invalid/v1/workspaces", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  ownerUserId: "usr_alice",
                  registryId: "local",
                  repository: "test-repo",
                  tag: "v1",
                  nodeId,
                  runtime: "docker",
                  spec: makeSpec({ runtime: { nodeRuntime: "host-vm" } }),
                }),
              }),
            ),
          );
          expect(conflictRes.status).toBe(400);

          // 3. Invalid non-node top-level `runtime: "boat"` with `nodeId` -> 400.
          const boatRes = yield* Effect.promise(() =>
            handler(
              new Request("http://sealant.invalid/v1/workspaces", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({
                  ownerUserId: "usr_alice",
                  registryId: "local",
                  repository: "test-repo",
                  tag: "v1",
                  nodeId,
                  runtime: "boat",
                  spec: makeSpec(),
                }),
              }),
            ),
          );
          expect(boatRes.status).toBe(400);
        }),
      );
    },
  );
});
