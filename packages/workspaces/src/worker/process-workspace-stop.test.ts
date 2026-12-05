/**
 * Unit tests for the shared stop path. The critical property is the latest-run guard: stopping a
 * SUPERSEDED runtime (restart's stop half, or the reaper sweeping a leftover container) must not
 * stamp "stopped" onto a workspace that is already relaunching — the reaper treats a live
 * container on a stored-"stopped" workspace as stranded and would kill the fresh runtime.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import {
  ConnectedAccountRepo,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type ConnectedAccountRepoService,
  type Workspace,
  type WorkspaceAttemptRepoService,
  type WorkspaceRuntimeInstance,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { attemptSnapshotRow, sourceSpec } from "@sealant/db/testing/rows";
import { Effect, Layer, Logger, Fiber } from "effect";

import { removalPending, removalRefused, type RuntimeAdapter } from "../runtime/runtime-adapter.js";
import { SealantRuntime } from "../sealantd/runtime/service.js";
import { captureStatus, fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import {
  EMPTY_CAPTURE_DRAIN_ENTRY,
  InMemoryCaptureDrainStore,
  inMemoryCaptureDrainLedger,
  removalState,
  type CaptureDrainEntry,
  type CaptureDrainLedger,
  type CaptureDrainSettings,
} from "./capture-drain.js";
import { processWorkspaceStopEffect } from "./process-workspace-stop.js";

/** What every runtime call is handed: the signal of the fiber that asked for it. */
const RUNTIME_CALL = { signal: expect.any(AbortSignal) };

/** A recovery ticket that holds no claim: admission answers only what excludes a recovery. */
const NO_CLAIM = { token: "no-recovery-claim" };

const runtimeInstance = (
  overrides: Partial<WorkspaceRuntimeInstance> = {},
): WorkspaceRuntimeInstance => ({
  imageScope: null,
  publication: null,
  publicationId: null,
  runId: "run_old",
  status: "ready",
  adapter: "docker",
  resourceId: "container-1",
  reference: "sealant-run-old",
  endpoint: null,
  errorCode: null,
  errorMessage: null,
  stopReason: null,
  launchCredentialInjections: null,
  launchedAt: new Date("2026-07-01T00:00:00.000Z"),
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
  // Null = a row that predates the column: the stop path reads the attempt snapshot.
  sourceKind: null,
  createdAt: new Date("2026-07-01T00:00:00.000Z"),
  updatedAt: new Date("2026-07-01T00:00:00.000Z"),
  ...overrides,
});

const workspaceRow = (overrides: Partial<Workspace> = {}): Workspace => ({
  id: "ws_1",
  name: "demo",
  ownerUserId: "user_1",
  repositoryId: null,
  repositoryProfileRevisionId: null,
  profileRevisionId: null,
  requestedByUserId: null,
  status: "queued",
  latestRunId: "run_old",
  expiresAt: null,
  createdAt: new Date("2026-07-01T00:00:00.000Z"),
  updatedAt: new Date("2026-07-01T00:00:00.000Z"),
  archivedAt: null,
  binds: [],
  idempotencyKey: null,
  sshUser: null,
  ...overrides,
});

/** A Docker-like adapter: it keeps an ended executor's remains, so a stop is made in two phases. */
const stubAdapter = (
  stop: RuntimeAdapter["stop"],
  inspect?: NonNullable<RuntimeAdapter["inspect"]>,
): RuntimeAdapter => ({
  id: "docker",
  keepsRemains: true,
  supports: () => ({ supported: true }),
  launch: async () => {
    throw new Error("not used in stop tests");
  },
  stop,
  ...(inspect === undefined ? {} : { inspect }),
});

interface Harness {
  readonly markStopped: ReturnType<typeof vi.fn>;
  readonly markRemoved: ReturnType<typeof vi.fn>;
  readonly markStopRequested: ReturnType<typeof vi.fn>;
  readonly setWorkspaceStatus: ReturnType<typeof vi.fn>;
  readonly getAttemptSnapshotByRunId: ReturnType<typeof vi.fn>;
  readonly layer: Layer.Layer<
    | WorkspaceRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
    | WorkspaceAttemptRepo
    | ConnectedAccountRepo
    | ConnectedAccountSyncRepo
    | ConnectedAccountBindingRepo
    | SealantRuntime
  >;
}

const makeHarness = (input: {
  readonly workspace: Workspace | undefined;
  readonly instance: WorkspaceRuntimeInstance | undefined;
  /**
   * The run's stored blueprint names a capture source (true), or the runtime instance records a
   * non-capture source (false). Absent: nothing records the source at all.
   */
  readonly captureSourced?: boolean;
  /** The daemon the drain talks to; default = one that must never be dialled. */
  readonly daemon?: Layer.Layer<SealantRuntime>;
}): Harness => {
  const markStopped = vi.fn((request: { runId: string }) =>
    Effect.succeed(runtimeInstance({ runId: request.runId, status: "stopped" })),
  );
  const markRemoved = vi.fn((_request: { runId: string; resourceId: string }) => Effect.void);
  const setWorkspaceStatus = vi.fn(() => Effect.succeed(input.workspace ?? null));
  const markStopRequested = vi.fn((_request: { runId: string; stopReason: string }) => Effect.void);

  const workspaceRepoLayer = Layer.succeed(WorkspaceRepo, {
    createWorkspace: () => Effect.die("unused"),
    getWorkspaceByAttemptId: () => Effect.succeed(input.workspace),
    getWorkspaceById: () => Effect.succeed(input.workspace),
    getWorkspaceByIdempotencyKey: () => Effect.succeed(undefined),
    setWorkspaceBinds: () => Effect.succeed(input.workspace ?? null),
    linkWorkspaceAttempt: () => Effect.die("unused"),
    listWorkspaces: () => Effect.succeed([]),
    listWorkspaceAttemptLinks: () => Effect.succeed([]),
    setWorkspaceName: () => Effect.die("unused"),
    setWorkspaceSshUser: () => Effect.die("unused"),
    setWorkspaceExpiry: () => Effect.die("unused"),
    setWorkspaceStatus,
  });

  const runtimeInstanceRepoLayer = Layer.mergeAll(
    Layer.succeed(WorkspaceRuntimeInstanceRepo, {
      upsertRuntimeInstance: () => Effect.die("unused"),
      markExited: () => Effect.die("unused"),
      markStopped,
      getRuntimeInstanceByRunId: () =>
        Effect.succeed(
          input.instance !== undefined && input.captureSourced === false
            ? { ...input.instance, sourceKind: "github" }
            : input.instance,
        ),
      listRuntimeInstancesByRunIds: () => Effect.succeed(new Map()),
      listRunningInstances: () => Effect.succeed(input.instance ? [input.instance] : []),
      markCaptureClaimed: () => Effect.void,
      markStopRequested,
      markRemoved,
    }),
    Layer.succeed(WorkspaceRuntimeLaunchRepo, {
      listRetainedLaunches: () => Effect.succeed([]),
      listStrandedLaunches: () => Effect.succeed([]),
      adoptStrandedLaunch: () => Effect.succeed(undefined),
      listUnidentifiedStrandedLaunches: () => Effect.succeed([]),
      identifyStrandedLaunch: () => Effect.succeed(undefined),
      failLostLaunch: () => Effect.succeed(undefined),
      renewLaunchLease: () => Effect.succeed(false),
      preemptLaunch: () => Effect.succeed(undefined),
    }),
    Layer.succeed(WorkspaceRuntimeRemainsRepo, {
      listPreservationCandidates: () => Effect.succeed([]),
      listUnsettledCaptureExecutors: () => Effect.succeed([]),
      listStoppedWithRemains: () => Effect.succeed([]),
      recordHostVmDisk: () => Effect.die("unused"),
      listHostVmBaseImages: () => Effect.succeed([]),
    }),
  );

  // The pre-teardown credential sync-back consults the attempt snapshot before the adapter stop;
  // returning undefined makes it a logged no-op without touching accounts or the exec bridge.
  const getAttemptSnapshotByRunId = vi.fn((runId: string) =>
    Effect.succeed(
      input.captureSourced === true
        ? attemptSnapshotRow({ runId, blueprintPayload: sourceSpec("capture") })
        : undefined,
    ),
  );
  const attemptRepoLayer = Layer.succeed(
    WorkspaceAttemptRepo,
    fakeService<WorkspaceAttemptRepoService>({
      getAttemptSnapshotByRunId,
    }),
  );
  const connectedAccountRepoLayer = Layer.mergeAll(
    Layer.succeed(ConnectedAccountRepo, fakeService<ConnectedAccountRepoService>({})),
    Layer.succeed(ConnectedAccountSyncRepo, fakeService<ConnectedAccountSyncRepoService>({})),
    Layer.succeed(ConnectedAccountBindingRepo, fakeService<ConnectedAccountBindingRepoService>({})),
  );
  const sealantRuntimeLayer =
    input.daemon ??
    Layer.succeed(SealantRuntime, {
      connect: () => Effect.die("exec bridge unused in stop tests"),
      openForwardConnection: () => Effect.die("forwards are unused in stop tests"),
    });

  return {
    markStopped,
    markRemoved,
    markStopRequested,
    setWorkspaceStatus,
    getAttemptSnapshotByRunId,
    layer: Layer.mergeAll(
      workspaceRepoLayer,
      runtimeInstanceRepoLayer,
      attemptRepoLayer,
      connectedAccountRepoLayer,
      sealantRuntimeLayer,
    ),
  };
};

describe("processWorkspaceStopEffect", () => {
  it.effect(
    "removes the container, marks the instance stopped, and settles the CURRENT runtime's workspace",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: runtimeInstance(),
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async () => ({
          adapter: "docker" as const,
          resourceId: "container-1",
          outcome: "stopped" as const,
        }));

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
        }).pipe(Effect.provide(harness.layer));

        // Two phases on a runtime that keeps remains: the executor ends, the stop is recorded, then
        // its remains go, and that removal is recorded.
        expect(stop.mock.calls.map(([input]) => input)).toEqual([
          { resourceId: "container-1", reference: "sealant-run-old", phase: "end" },
          { resourceId: "container-1", reference: "sealant-run-old", phase: "remove" },
        ]);
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(harness.markRemoved).toHaveBeenCalledWith({
          runId: "run_old",
          resourceId: "container-1",
        });
        expect(harness.setWorkspaceStatus).toHaveBeenCalledWith({ id: "ws_1", status: "stopped" });
        const [endCall, removeCall] = stop.mock.invocationCallOrder;
        const [stoppedCall] = harness.markStopped.mock.invocationCallOrder;
        const [removedCall] = harness.markRemoved.mock.invocationCallOrder;
        expect(endCall).toBeLessThan(stoppedCall ?? 0);
        expect(stoppedCall).toBeLessThan(removeCall ?? 0);
        expect(removeCall).toBeLessThan(removedCall ?? 0);
      }),
  );

  it.effect(
    "stops a runtime that keeps no remains in one call, as before, and records it stopped and removed",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          captureSourced: false,
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: runtimeInstance(),
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async () => ({
          adapter: "docker" as const,
          resourceId: "container-1",
          outcome: "stopped" as const,
        }));
        const { keepsRemains: _keepsRemains, ...withoutRemains } = stubAdapter(stop);

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [withoutRemains],
        }).pipe(Effect.provide(harness.layer));

        // No phase: the one call Kubernetes, MicroVM and Cloudflare always received.
        expect(stop.mock.calls.map(([input]) => input)).toEqual([
          { resourceId: "container-1", reference: "sealant-run-old" },
        ]);
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(harness.markRemoved).toHaveBeenCalledWith({
          runId: "run_old",
          resourceId: "container-1",
        });
        expect(stop.mock.invocationCallOrder[0]).toBeLessThan(
          harness.markStopped.mock.invocationCallOrder[0] ?? 0,
        );
      }),
  );

  it.effect(
    "records the stop when the executor ended but removing its remains failed, and leaves the removal unrecorded for the remains sweep",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          captureSourced: false,
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: runtimeInstance(),
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async (input) => {
          if (input.phase === "remove") {
            throw new Error("Error response from daemon: device or resource busy");
          }
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          };
        });

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
        }).pipe(Effect.provide(harness.layer));

        expect(outcome).toBe("stopped");
        expect(stop).toHaveBeenCalledTimes(2);
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(harness.markRemoved).not.toHaveBeenCalled();
        expect(harness.setWorkspaceStatus).toHaveBeenCalledWith({ id: "ws_1", status: "stopped" });
      }),
  );

  it.effect("fails the stop, recording nothing, when the executor could not be ended", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        captureSourced: false,
        workspace: workspaceRow({ latestRunId: "run_old" }),
        instance: runtimeInstance(),
      });
      const stop = vi.fn<RuntimeAdapter["stop"]>(async () => {
        throw new Error(
          "Workspace container 'sealant-run-old' is still running after it was asked to end",
        );
      });

      expect(
        yield* Effect.flip(
          processWorkspaceStopEffect({
            workspaceId: "ws_1",
            runId: "run_old",
            stopReason: "user",
            runtimeAdapters: [stubAdapter(stop)],
          }).pipe(Effect.provide(harness.layer)),
        ),
      ).toMatchObject({ message: expect.stringMatching(/still running/) });

      // The end's failure is the stop's: nothing is recorded over a container that may still run.
      expect(stop).toHaveBeenCalledTimes(1);
      expect(stop.mock.calls[0]?.[0]?.phase).toBe("end");
      expect(harness.markStopped).not.toHaveBeenCalled();
      expect(harness.markRemoved).not.toHaveBeenCalled();
      expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "does NOT settle the workspace row when the stopped run is SUPERSEDED (restart race)",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          // The workspace has already moved on to a new attempt (restart persisted first).
          workspace: workspaceRow({ latestRunId: "run_new", status: "queued" }),
          instance: runtimeInstance({ runId: "run_old" }),
        });

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [
            stubAdapter(async () => ({
              adapter: "docker",
              resourceId: "container-1",
              outcome: "stopped",
            })),
          ],
        }).pipe(Effect.provide(harness.layer));

        expect(harness.markStopped).toHaveBeenCalledOnce();
        expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "aborts the status writes when the adapter stop fails (never records a false stop)",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          workspace: workspaceRow(),
          instance: runtimeInstance(),
        });

        expect(
          yield* Effect.flip(
            processWorkspaceStopEffect({
              workspaceId: "ws_1",
              runId: "run_old",
              stopReason: "user",
              runtimeAdapters: [
                stubAdapter(async () => {
                  throw new Error("Cannot connect to the Docker daemon");
                }),
              ],
            }).pipe(Effect.provide(harness.layer)),
          ),
        ).toMatchObject({ message: expect.stringMatching(/Docker daemon/) });

        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "keeps a runtime whose source is unknown when the stop passes no capture drain (fail closed)",
    () =>
      Effect.gen(function* () {
        // Follow-up to review 2: an omitted `captureDrain` used to mean "not capture-sourced", so any
        // caller that forgot it removed a capture executor without a drain or any evidence.
        for (const inspect of [
          async () => ({ state: "running" as const }),
          async () => ({ state: "exited" as const, exitCode: 75 }),
        ]) {
          const harness = makeHarness({ workspace: workspaceRow(), instance: runtimeInstance() });
          const stop = vi.fn(async () => ({
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          }));
          const outcome = yield* processWorkspaceStopEffect({
            workspaceId: "ws_1",
            runId: "run_old",
            stopReason: "user",
            runtimeAdapters: [stubAdapter(stop, inspect)],
          }).pipe(Effect.provide(harness.layer));
          expect(outcome).toBe("kept");
          expect(stop).not.toHaveBeenCalled();
          expect(harness.markStopped).not.toHaveBeenCalled();
        }
      }),
  );

  it.effect("keeps a capture-sourced runtime when the stop passes no capture drain", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
      });
      const stop = vi.fn(async () => ({
        adapter: "docker" as const,
        resourceId: "container-1",
        outcome: "stopped" as const,
      }));
      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop)],
      }).pipe(Effect.provide(harness.layer));
      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "skips the container teardown entirely when no runtime instance exists, but still settles the row",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: undefined,
        });
        const stop = vi.fn(async () => ({
          adapter: "docker" as const,
          resourceId: "container-1",
          outcome: "stopped" as const,
        }));

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
        }).pipe(Effect.provide(harness.layer));

        expect(stop).not.toHaveBeenCalled();
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(harness.setWorkspaceStatus).toHaveBeenCalledWith({ id: "ws_1", status: "stopped" });
      }),
  );

  it.effect(
    "runs the credential sync-back BEFORE the container is destroyed (docker teardown path)",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: runtimeInstance(),
        });
        const order: string[] = [];
        harness.getAttemptSnapshotByRunId.mockImplementation((_runId: string) => {
          order.push("sync-back");
          return Effect.succeed(undefined);
        });
        const stop = vi.fn(async () => {
          order.push("adapter-stop");
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          };
        });

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
        }).pipe(Effect.provide(harness.layer));

        // Rotated session files can only be read while the container is alive.
        expect(order).toEqual(["sync-back", "adapter-stop", "adapter-stop"]);
      }),
  );

  it.effect(
    "skips the sync-back when the adapter reports the runtime already ended, and still tears down",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          workspace: workspaceRow({ latestRunId: "run_old" }),
          instance: runtimeInstance(),
        });
        const order: string[] = [];
        harness.getAttemptSnapshotByRunId.mockImplementation((_runId: string) => {
          order.push("sync-back");
          return Effect.succeed(undefined);
        });
        const stop = vi.fn(async () => {
          order.push("adapter-stop");
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "not-found" as const,
          };
        });
        const inspect = vi.fn(async () => ({ state: "missing" as const }));

        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop, inspect)],
        }).pipe(Effect.provide(harness.layer));

        expect(inspect).toHaveBeenCalledWith({ resourceId: "container-1" }, RUNTIME_CALL);
        // Nothing to read from a runtime that is gone: straight to the (idempotent) teardown.
        expect(order).toEqual(["adapter-stop", "adapter-stop"]);
        expect(harness.markStopped).toHaveBeenCalledTimes(1);
        expect(harness.setWorkspaceStatus).toHaveBeenCalledWith({ id: "ws_1", status: "stopped" });
      }),
  );

  it.effect("keeps the sync-back when the liveness read itself fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        // A git-sourced run: no captures, so a plain stop removes it.
        captureSourced: false,
        workspace: workspaceRow({ latestRunId: "run_old" }),
        instance: runtimeInstance(),
      });
      const order: string[] = [];
      harness.getAttemptSnapshotByRunId.mockImplementation((_runId: string) => {
        order.push("sync-back");
        return Effect.succeed(undefined);
      });
      const stop = vi.fn(async () => {
        order.push("adapter-stop");
        return {
          adapter: "docker" as const,
          resourceId: "container-1",
          outcome: "stopped" as const,
        };
      });
      const inspect = vi.fn(async () => {
        throw new Error("daemon unreachable");
      });

      yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [stubAdapter(stop, inspect)],
      }).pipe(Effect.provide(harness.layer));

      expect(order).toEqual(["sync-back", "adapter-stop", "adapter-stop"]);
    }),
  );
});

const stopped = () =>
  vi.fn(async () => ({
    adapter: "docker" as const,
    resourceId: "container-1",
    outcome: "stopped" as const,
  }));

/** A ledger whose record of run_old holds `entry`. */
const withEntry = (entry: Partial<CaptureDrainEntry>) => {
  const ledger = inMemoryCaptureDrainLedger();
  ledger.store.rows.set("run_old", {
    entry: { ...EMPTY_CAPTURE_DRAIN_ENTRY, ...entry },
    observation: undefined,
    owner: undefined,
    expiresAt: undefined,
  });
  return ledger;
};

describe("processWorkspaceStopEffect · drain before stop", () => {
  const FAST: CaptureDrainSettings = {
    pollIntervalMs: 1,
    stallWindowMs: 30,
    unreachableWindowMs: 30,
    requestTimeoutMs: 1_000,
  };
  const drainOptions = (ledger = inMemoryCaptureDrainLedger()) => ({
    captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "test reaper" },
  });

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("drains a capture-sourced runtime until its final flush is complete, then stops it", () =>
    Effect.gen(function* () {
      const daemon = fakeCaptureDaemon([
        captureStatus({ pending: 2, uploadedBytes: 5 }),
        savedStatus({ uploadedBytes: 9 }),
      ]);
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: daemon.layer,
      });
      const stop = removedStop();

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop)],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("stopped");
      expect(daemon.calls.slice(0, 2)).toEqual(["flush", "status"]);
      expect(stop).toHaveBeenCalledTimes(2);
      expect(harness.markStopped).toHaveBeenCalledWith({
        runId: "run_old",
        stopReason: "expired",
      });
    }),
  );

  it.effect(
    "leaves a run to the stop in flight: the stranded reaper neither drains nor removes it (e2e 5)",
    () =>
      Effect.gen(function* () {
        // e2e 5: the lifecycle stop's drain saw the final flush complete and was removing the
        // container (`docker stop` waits the grace); the stranded reaper saw the workspace `stopped`
        // and the runtime still up, drained it again, and retried the daemon — shut down by then —
        // 12 times over 55 s after the container was gone.
        const daemon = fakeCaptureDaemon([savedStatus(), "unreachable"]);
        const harness = makeHarness({
          workspace: workspaceRow({ status: "stopped" }),
          instance: runtimeInstance(),
          captureSourced: true,
          daemon: daemon.layer,
        });
        const store = new InMemoryCaptureDrainStore();
        const removalStarted = Promise.withResolvers<void>();
        const removalDone = Promise.withResolvers<void>();
        const lifecycleStop = vi.fn(async () => {
          removalStarted.resolve();
          await removalDone.promise;
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          };
        });
        const inspect = vi.fn(async () => ({ state: "running" as const }));
        const stopWith = (label: string, stop: RuntimeAdapter["stop"]) =>
          processWorkspaceStopEffect({
            workspaceId: "ws_1",
            runId: "run_old",
            stopReason: "user",
            runtimeAdapters: [stubAdapter(stop, inspect)],
            captureDrain: {
              ledger: inMemoryCaptureDrainLedger({ store }),
              settings: { ...FAST, unreachableWindowMs: 60_000, pollIntervalMs: 5 },
              budgetMs: 300,
              label,
            },
          }).pipe(Effect.provide(harness.layer));

        const lifecycle = yield* Effect.forkChild(stopWith("lifecycle stop", lifecycleStop));
        yield* Effect.promise(() => removalStarted.promise);
        const reaperStop = stopped();
        const reaper = yield* stopWith("stranded reaper", reaperStop);

        expect(reaper).toBe("busy");
        expect(reaperStop).not.toHaveBeenCalled();
        // Only the lifecycle stop's FINAL reached the daemon.
        expect(daemon.connect).toHaveBeenCalledTimes(1);

        removalDone.resolve();
        expect(yield* Fiber.join(lifecycle)).toBe("stopped");
        // Released: a later sweep may take the run again.
        expect(store.rows.get("run_old")?.owner).toBeUndefined();
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("keeps a runtime whose daemon answers but whose queue stalled: no stop, no writes", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: fakeCaptureDaemon([captureStatus({ pending: 7, uploadedBytes: 1 })]).layer,
      });
      const stop = removedStop();

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop)],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
      expect(harness.markStopped).not.toHaveBeenCalled();
      expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("defers the stop while the queue is still moving and the budget is spent", () =>
    Effect.gen(function* () {
      let uploaded = 0;
      const moving = Array.from({ length: 100 }, () => {
        uploaded += 1;
        return captureStatus({ pending: 3, uploadedBytes: uploaded });
      });
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: fakeCaptureDaemon(moving).layer,
      });
      const stop = removedStop();

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [stubAdapter(stop)],
        captureDrain: {
          ledger: inMemoryCaptureDrainLedger(),
          settings: FAST,
          budgetMs: 3,
          label: "lifecycle stop",
        },
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("draining");
      expect(stop).not.toHaveBeenCalled();
      expect(harness.markStopped).not.toHaveBeenCalled();
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("keeps a runtime whose daemon is silent while the runtime reports it running", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      const inspect = vi.fn(async () => ({ state: "running" as const }));

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop, inspect)],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
      expect(harness.markStopped).not.toHaveBeenCalled();
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("stops once the daemon is silent and the runtime reports the executor gone", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      // Running when the stop starts; gone by the time the silence is judged.
      const inspect = vi
        .fn<NonNullable<RuntimeAdapter["inspect"]>>()
        .mockResolvedValueOnce({ state: "running" })
        .mockResolvedValue({ state: "missing" });

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop, inspect)],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("stopped");
      expect(stop).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("keeps a capture-sourced runtime this worker cannot address", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ adapter: "microvm", endpoint: null }),
        captureSourced: true,
      });
      const stop = removedStop();
      const adapter = { ...stubAdapter(stop), id: "microvm" as const };

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [adapter],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
    }),
  );

  it.effect("never dials the daemon for a workspace that is not capture-sourced", () =>
    Effect.gen(function* () {
      const daemon = fakeCaptureDaemon([captureStatus({ pending: 9 })]);
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: false,
        daemon: daemon.layer,
      });
      const stop = removedStop();

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop)],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("stopped");
      expect(daemon.calls).toEqual([]);
      expect(stop).toHaveBeenCalledTimes(2);
    }),
  );

  it.effect("skips the drain for a runtime the adapter already reports ended", () =>
    Effect.gen(function* () {
      const daemon = fakeCaptureDaemon([captureStatus({ pending: 9 })]);
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance(),
        captureSourced: true,
        daemon: daemon.layer,
      });
      const stop = removedStop();

      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(stop, async () => ({ state: "missing" as const }))],
        ...drainOptions(),
      }).pipe(Effect.provide(harness.layer));

      expect(outcome).toBe("stopped");
      expect(daemon.calls).toEqual([]);
    }),
  );

  it.effect(
    "keeps a runtime whose queue is empty but whose daemon never confirmed the flush complete",
    () =>
      Effect.gen(function* () {
        // sealantd 0.18.2 (the pinned daemon) answers an empty queue without `complete`: bulk it never
        // snapshotted can still sit on the executor's disk. Not saved, so not stopped.
        const daemon = fakeCaptureDaemon([captureStatus({ pending: 0, registered: 3 })]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance(),
          captureSourced: true,
          daemon: daemon.layer,
        });
        const stop = removedStop();

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [stubAdapter(stop)],
          ...drainOptions(),
        }).pipe(Effect.provide(harness.layer));

        expect(outcome).toBe("kept");
        expect(stop).not.toHaveBeenCalled();
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "drains a run whose source nothing records (no source kind, no attempt snapshot): fail closed",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([captureStatus({ pending: 4, uploadedBytes: 1 })]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: null }),
          daemon: daemon.layer,
        });
        const stop = removedStop();

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [stubAdapter(stop)],
          ...drainOptions(),
        }).pipe(Effect.provide(harness.layer));

        expect(daemon.calls[0]).toBe("flush");
        expect(outcome).toBe("kept");
        expect(stop).not.toHaveBeenCalled();
        expect(harness.markStopped).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "drains a run the runtime instance records as capture-sourced even without a snapshot",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([savedStatus()]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: daemon.layer,
        });
        const stop = removedStop();

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [stubAdapter(stop)],
          ...drainOptions(),
        }).pipe(Effect.provide(harness.layer));

        expect(outcome).toBe("stopped");
        expect(daemon.calls).toEqual(["flush"]);
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "reads credentials back BEFORE the final flush (the daemon refuses exec after it), once",
    () =>
      Effect.gen(function* () {
        const order: string[] = [];
        const daemon = fakeCaptureDaemon([captureStatus({ pending: 2, uploadedBytes: 1 })]);
        const connect = daemon.connect.getMockImplementation();
        daemon.connect.mockImplementation((...args: Parameters<NonNullable<typeof connect>>) => {
          order.push("daemon");
          return connect?.(...args) ?? Effect.die("no implementation");
        });
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: daemon.layer,
        });
        harness.getAttemptSnapshotByRunId.mockImplementation((_runId: string) =>
          Effect.sync(() => {
            order.push("sync-back");
            return undefined;
          }),
        );
        const ledger = inMemoryCaptureDrainLedger();
        const run = () =>
          processWorkspaceStopEffect({
            workspaceId: "ws_1",
            runId: "run_old",
            stopReason: "expired",
            runtimeAdapters: [stubAdapter(stopped())],
            captureDrain: { ledger, settings: FAST, budgetMs: 2, label: "test reaper" },
          }).pipe(Effect.provide(harness.layer));

        expect(yield* run()).toBe("draining");
        expect(order[0]).toBe("sync-back");
        expect(order.indexOf("sync-back")).toBeLessThan(order.indexOf("daemon"));

        // The next sweep continues the drain; the daemon already had its FINAL flush, so no exec.
        order.length = 0;
        yield* run();
        expect(order).not.toContain("sync-back");
      }),
  );

  it.effect("keeps an executor that exited after a final flush it never confirmed complete", () =>
    Effect.gen(function* () {
      // First sweep: the daemon answers the FINAL flush but reports it incomplete.
      const ledger = inMemoryCaptureDrainLedger();
      const first = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon([
          captureStatus({ pending: 0, complete: false, incompleteReason: "ship-failed" }),
        ]).layer,
      });
      const firstStop = stopped();
      expect(
        yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [stubAdapter(firstStop, async () => ({ state: "running" as const }))],
          captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "test reaper" },
        }).pipe(Effect.provide(first.layer)),
      ).toBe("kept");

      // The daemon then exited (75) with its staging on disk; the container is exited, not gone.
      const second = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const secondStop = stopped();
      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "expired",
        runtimeAdapters: [stubAdapter(secondStop, async () => ({ state: "exited" as const }))],
        captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "test reaper" },
      }).pipe(Effect.provide(second.layer));

      expect(outcome).toBe("kept");
      expect(secondStop).not.toHaveBeenCalled();
      expect(second.markStopped).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "keeps an exited capture executor that no drain ever reached (sealantd exited 75 on its own)",
    () =>
      Effect.gen(function* () {
        // Review 2 #2: a plain `docker stop`, or sealantd's own shutdown FINAL failing its uploads,
        // exits 75 with the only copy of the staged captures on the container's disk. No sealant drain
        // ran, so the ledger is empty: nothing proves the work saved, and the executor is kept.
        const daemon = fakeCaptureDaemon(["unreachable"]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          captureSourced: true,
          daemon: daemon.layer,
        });
        const stop = removedStop();
        const ledger = inMemoryCaptureDrainLedger();

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [
            stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 75 })),
          ],
          captureDrain: { ledger, settings: FAST, budgetMs: 1, label: "test reaper" },
        }).pipe(Effect.provide(harness.layer));

        expect(outcome).toBe("kept");
        expect(stop).not.toHaveBeenCalled();
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(ledger.store.rows.get("run_old")?.observation).toMatchObject({
          state: "kept",
          detail: expect.stringContaining("executor exited"),
        });
      }),
  );

  const exitedStop = (ledger: CaptureDrainLedger) =>
    Effect.gen(function* () {
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [
          stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 75 })),
        ],
        captureDrain: { ledger, settings: FAST, budgetMs: 1, label: "lifecycle stop" },
      }).pipe(Effect.provide(harness.layer));
      return { outcome, stop, harness };
    });

  it.effect(
    "removes an exited capture executor the control plane attested complete for THIS executor",
    () =>
      Effect.gen(function* () {
        // sealant's last observation was made while the head was still short of the sealed capture:
        // the seal came after it (a FINAL whose answer was lost).
        const ledger = withEntry({
          last: captureStatus({ epoch: 3, headN: 40, pending: 1, complete: false }),
          completionAttested: {
            executorId: "container-1",
            epoch: 3,
            captureN: 41,
            atMs: Date.now(),
            by: "user_1",
          },
        });
        const { outcome, stop } = yield* exitedStop(ledger);
        expect(outcome).toBe("stopped");
        expect(stop).toHaveBeenCalledTimes(2);
        expect(ledger.store.rows.get("run_old")?.observation).toMatchObject({
          state: "stopped",
          detail: expect.stringContaining("attested a sealed final capture"),
        });
      }),
  );

  it.effect(
    "keeps an exited executor whose seal sealant's own later observation contradicts (review 4 #1)",
    () =>
      Effect.gen(function* () {
        // Capture 41 was sealed; later the disk changed and the FINAL could not snapshot it
        // (`snapshot-failed`, no newer capture registered: the head is still 41). sealant read that
        // failed answer after the seal: a received failure is not overridden by an older seal.
        const sealedAtMs = Date.now() - 120_000;
        for (const variant of [
          { headN: 41, lastAtMs: sealedAtMs + 30_000, sealedAtMs },
          // No seal time: the seal cannot be shown to follow an incomplete observation at its head.
          { headN: 41, lastAtMs: sealedAtMs - 600_000, sealedAtMs: undefined },
          // A later capture than the sealed one exists: the seal does not cover it.
          { headN: 42, lastAtMs: sealedAtMs - 600_000, sealedAtMs },
        ]) {
          const ledger = withEntry({
            last: captureStatus({
              epoch: 3,
              headN: variant.headN,
              complete: false,
              incompleteReason: "snapshot-failed",
              unreadable: 1,
            }),
            lastAtMs: variant.lastAtMs,
            completionAttested: {
              executorId: "container-1",
              epoch: 3,
              captureN: 41,
              ...(variant.sealedAtMs === undefined ? {} : { sealedAtMs: variant.sealedAtMs }),
              atMs: Date.now(),
              by: "user_1",
            },
          });
          const { outcome, stop } = yield* exitedStop(ledger);
          expect(outcome).toBe("kept");
          expect(stop).not.toHaveBeenCalled();
        }
      }),
  );

  it.effect(
    "keeps an exited executor whose attestation names another executor or an older epoch",
    () =>
      Effect.gen(function* () {
        for (const attested of [
          { executorId: "container-OTHER", epoch: 3 },
          { executorId: "container-1", epoch: 2 },
        ]) {
          const ledger = withEntry({
            last: captureStatus({ epoch: 3, pending: 1, complete: false }),
            completionAttested: { ...attested, captureN: 41, atMs: Date.now(), by: "user_1" },
          });
          const { outcome, stop } = yield* exitedStop(ledger);
          expect(outcome).toBe("kept");
          expect(stop).not.toHaveBeenCalled();
        }
      }),
  );

  it.effect(
    "removes an exited capture executor whose final flush sealant itself observed complete",
    () =>
      Effect.gen(function* () {
        const { outcome, stop } = yield* exitedStop(withEntry({ last: savedStatus() }));
        expect(outcome).toBe("stopped");
        expect(stop).toHaveBeenCalledTimes(2);
      }),
  );

  it.effect("keeps an exited capture executor when its drain record cannot be read", () =>
    Effect.gen(function* () {
      const readable = inMemoryCaptureDrainLedger();
      const unreadable: CaptureDrainLedger = {
        ...readable,
        read: () => Effect.succeed({ readable: false as const }),
      };
      const { outcome, stop } = yield* exitedStop(unreadable);
      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "logs a discard as requested before it terminates, and never as done when the stop fails",
    () =>
      Effect.gen(function* () {
        // Review 2 #15: the log said "terminated without a drain" before the adapter was asked.
        const ledger = inMemoryCaptureDrainLedger();
        ledger.store.rows.set("run_old", {
          entry: {
            lastProgressAt: undefined,
            last: undefined,
            unreachableSince: undefined,
            keptLogged: false,
            silentLogged: false,
            discardRequested: { atMs: Date.parse("2026-09-27T12:00:00.000Z"), by: "user_1" },
          },
          observation: undefined,
          owner: undefined,
          expiresAt: undefined,
        });
        const harness = makeHarness({
          workspace: workspaceRow({ status: "stopped" }),
          instance: runtimeInstance({ sourceKind: "capture" }),
        });
        const lines: string[] = [];
        const recorder = Logger.make(({ message }) => {
          lines.push(Array.isArray(message) ? message.join(" ") : String(message));
        });

        expect(
          yield* Effect.flip(
            processWorkspaceStopEffect({
              workspaceId: "ws_1",
              runId: "run_old",
              stopReason: "user",
              runtimeAdapters: [
                stubAdapter(async () => {
                  throw new Error("docker daemon unreachable");
                }),
              ],
              captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "lifecycle stop" },
            }).pipe(Effect.provide(harness.layer), Effect.provide(Logger.layer([recorder]))),
          ),
        ).toMatchObject({ message: expect.stringMatching(/unreachable/) });

        expect(lines.some((line) => line.includes("discard requested"))).toBe(true);
        expect(lines.some((line) => /terminated without a drain|was terminated/.test(line))).toBe(
          false,
        );
        expect(ledger.store.rows.get("run_old")?.observation?.state).not.toBe("discarded");
      }),
  );

  it.effect("records the stop under way before the runtime is asked to go", () =>
    Effect.gen(function* () {
      const order: string[] = [];
      const harness = makeHarness({
        // A git-sourced run: no captures, so a plain stop removes it.
        captureSourced: false,
        workspace: workspaceRow(),
        instance: runtimeInstance(),
      });
      harness.markStopRequested.mockImplementation(() =>
        Effect.sync(() => {
          order.push("stop-requested");
        }),
      );
      const stop = vi.fn(async () => {
        order.push("adapter-stop");
        return {
          adapter: "docker" as const,
          resourceId: "container-1",
          outcome: "stopped" as const,
        };
      });

      yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [stubAdapter(stop)],
      }).pipe(Effect.provide(harness.layer));

      expect(order).toEqual(["stop-requested", "adapter-stop", "adapter-stop"]);
      expect(harness.markStopRequested).toHaveBeenCalledWith({
        runId: "run_old",
        stopReason: "user",
      });
    }),
  );

  it.effect(
    "completes a stop whose launch-material cleanup fails (a directory the container re-owned)",
    () =>
      Effect.gen(function* () {
        // End to end: rmdir of the secret-env staging dir failed with EPERM after the container was
        // removed, the stop threw, and the row was never recorded stopped.
        const harness = makeHarness({
          // A git-sourced run: no captures, so a plain stop removes it.
          captureSourced: false,
          workspace: workspaceRow(),
          instance: runtimeInstance(),
        });
        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stopped())],
          launchMaterialStager: {
            stage: async () => ({}),
            removeSecretEnv: async () => undefined,
            removeAll: async () => {
              throw Object.assign(new Error("EPERM: operation not permitted, rmdir"), {
                code: "EPERM",
              });
            },
          },
        }).pipe(Effect.provide(harness.layer));
        expect(outcome).toBe("stopped");
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(harness.setWorkspaceStatus).toHaveBeenCalledWith({ id: "ws_1", status: "stopped" });
      }),
  );

  it.effect("records a failed stop on the drain, and the retry that succeeds replaces it", () =>
    Effect.gen(function* () {
      const ledger = inMemoryCaptureDrainLedger();
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon([savedStatus()]).layer,
      });
      const run = (stop: RuntimeAdapter["stop"]) =>
        processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
          captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "lifecycle stop" },
        }).pipe(Effect.provide(harness.layer));

      expect(
        yield* Effect.flip(
          run(async () => {
            throw new Error("removal of container is already in progress");
          }),
        ),
      ).toMatchObject({ message: expect.stringMatching(/already in progress/) });
      expect(ledger.store.rows.get("run_old")?.observation).toMatchObject({
        state: "stop-failed",
        detail: expect.stringMatching(/already in progress.*retries/),
      });
      expect(harness.markStopped).not.toHaveBeenCalled();

      expect(yield* run(stopped())).toBe("stopped");
      expect(ledger.store.rows.get("run_old")?.observation?.state).toBe("stopped");
    }),
  );

  it.effect(
    "terminates a run whose owner discarded its unsaved captures, without a drain, and records it",
    () =>
      Effect.gen(function* () {
        const ledger = inMemoryCaptureDrainLedger();
        ledger.store.rows.set("run_old", {
          entry: {
            lastProgressAt: undefined,
            last: undefined,
            unreachableSince: undefined,
            keptLogged: false,
            silentLogged: false,
            discardRequested: { atMs: Date.parse("2026-09-27T12:00:00.000Z"), by: "user_1" },
          },
          observation: { state: "kept", detail: "not saved · not confirmed" },
          owner: undefined,
          expiresAt: undefined,
        });
        const daemon = fakeCaptureDaemon([captureStatus({ pending: 5 })]);
        const harness = makeHarness({
          workspace: workspaceRow({ status: "stopped" }),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: daemon.layer,
        });
        const stop = removedStop();

        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [stubAdapter(stop)],
          captureDrain: { ledger, settings: FAST, budgetMs: 1_000, label: "stranded reaper" },
        }).pipe(Effect.provide(harness.layer));

        expect(outcome).toBe("stopped");
        expect(daemon.connect).not.toHaveBeenCalled();
        expect(stop).toHaveBeenCalledWith(
          {
            resourceId: "container-1",
            reference: "sealant-run-old",
            fence: true,
            phase: "end",
          },
          RUNTIME_CALL,
        );
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(ledger.store.rows.get("run_old")?.observation).toMatchObject({
          state: "discarded",
          detail: expect.stringContaining("by user_1"),
        });
      }),
  );
});

/** An adapter stop that removes the runtime. */
const removedStop = () =>
  vi.fn(async () => ({
    adapter: "docker" as const,
    resourceId: "container-1",
    outcome: "stopped" as const,
  }));

// Review 6 #3: the stop read a complete on record, then awaited the runtime's inspection; meanwhile
// another path (the public status route) recorded a newer failure from the same executor. The
// removal is decided on the evidence as it stands after the inspection, and authorized against
// it: the ended executor is retained, not removed on the stale complete.
describe("an ended executor's removal is decided on current evidence (review 6 #3)", () => {
  const settings = {
    pollIntervalMs: 1,
    stallWindowMs: 100,
    unreachableWindowMs: 100,
    requestTimeoutMs: 100,
  };
  const stager = {
    stage: async () => ({}),
    removeSecretEnv: async () => undefined,
    removeAll: async () => undefined,
  };

  it.effect("retains it when a newer failure is recorded while its runtime is inspected", () =>
    Effect.gen(function* () {
      const ledger = inMemoryCaptureDrainLedger();
      yield* ledger.recordStatus(
        "run_old",
        savedStatus({ epoch: 3, headN: 7 }),
        Date.now() - 1_000,
      );
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [
          stubAdapter(stop, async () => {
            // Received by another sealant path while the stop waits on the runtime.
            await Effect.runPromise(
              ledger.recordStatus(
                "run_old",
                captureStatus({
                  epoch: 3,
                  headN: 8,
                  complete: false,
                  incompleteReason: "snapshot-failed",
                  unreadable: 1,
                }),
                Date.now(),
              ),
            );
            return { state: "exited" as const, exitCode: 75 };
          }),
        ],
        captureDrain: { ledger, settings, budgetMs: 1, label: "review 6 #3" },
        launchMaterialStager: stager,
      }).pipe(Effect.provide(harness.layer));
      expect(outcome).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
      expect(ledger.store.rows.get("run_old")?.entry.retained).toBeDefined();
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("retains it while an observation of it is in flight, and removes it once none is", () =>
    Effect.gen(function* () {
      const ledger = inMemoryCaptureDrainLedger();
      yield* ledger.recordStatus(
        "run_old",
        savedStatus({ epoch: 3, headN: 7 }),
        Date.now() - 1_000,
      );
      // Another path asked the daemon and has not recorded (or could not record) the answer.
      const fence = yield* ledger.openObservation("run_old", 60_000);
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      const run = () =>
        processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "user",
          runtimeAdapters: [
            stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 0 })),
          ],
          captureDrain: { ledger, settings, budgetMs: 1, label: "review 6 #5" },
          launchMaterialStager: stager,
        }).pipe(Effect.provide(harness.layer));
      expect(yield* run()).toBe("kept");
      expect(stop).not.toHaveBeenCalled();
      // The observation received nothing: resolved, the recorded complete stands.
      if (fence !== undefined) {
        yield* ledger.closeObservation("run_old", fence);
      }
      expect(yield* run()).toBe("stopped");
      expect(stop).toHaveBeenCalledTimes(2);
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("waits for an observation in flight to be recorded, then decides on what it said", () =>
    Effect.gen(function* () {
      const ledger = inMemoryCaptureDrainLedger();
      yield* ledger.recordStatus(
        "run_old",
        savedStatus({ epoch: 3, headN: 7 }),
        Date.now() - 1_000,
      );
      // A status poll is in flight when the stop decides; its answer — the same complete — is
      // recorded a moment later.
      const fence = yield* ledger.openObservation("run_old", 60_000);
      setTimeout(() => {
        void Effect.runPromise(
          ledger.recordStatus("run_old", savedStatus({ epoch: 3, headN: 7 }), Date.now(), fence),
        );
      }, 50);
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const stop = removedStop();
      const outcome = yield* processWorkspaceStopEffect({
        workspaceId: "ws_1",
        runId: "run_old",
        stopReason: "user",
        runtimeAdapters: [
          stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 0 })),
        ],
        captureDrain: { ledger, settings, budgetMs: 1, label: "review 6 #5" },
        launchMaterialStager: stager,
      }).pipe(Effect.provide(harness.layer));
      expect(outcome).toBe("stopped");
      expect(stop).toHaveBeenCalledTimes(2);
    }),
  );
});

/** A newer failure from the same executor, after the complete at head 7. */
const newerFailure = () =>
  captureStatus({
    epoch: 3,
    headN: 8,
    complete: false,
    incompleteReason: "snapshot-failed",
    unreadable: 1,
  });

/** A ledger holding the executor's complete at head 7. */
const seededWithComplete = () =>
  Effect.gen(function* () {
    const ledger = inMemoryCaptureDrainLedger();
    yield* ledger.recordStatus("run_old", savedStatus({ epoch: 3, headN: 7 }), Date.now() - 1_000);
    return ledger;
  });

// Review 7 #5 (decision 21): authorizing the removal returned a reusable boolean and committed;
// an observation opened after it — while the stop awaited `markStopRequested` — recorded a newer
// failure, and the stop removed the executor on the complete it had decided on. The removal is
// now an owned durable transition: from its authorization no observation is admitted, a status
// recorded anyway voids it, the stop re-checks it right before the runtime call (deciding again
// when it was voided) and records it `deleted` after.
describe("an ended executor's removal is an owned transition (review 7 #5)", () => {
  const settings = {
    pollIntervalMs: 1,
    stallWindowMs: 100,
    unreachableWindowMs: 100,
    requestTimeoutMs: 100,
  };
  const stager = {
    stage: async () => ({}),
    removeSecretEnv: async () => undefined,
    removeAll: async () => undefined,
  };
  const stopWith = (
    ledger: ReturnType<typeof inMemoryCaptureDrainLedger>,
    harness: ReturnType<typeof makeHarness>,
    stop: RuntimeAdapter["stop"],
  ) =>
    processWorkspaceStopEffect({
      workspaceId: "ws_1",
      runId: "run_old",
      stopReason: "user",
      runtimeAdapters: [
        stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 75 })),
      ],
      captureDrain: { ledger, settings, budgetMs: 1, label: "review 7 #5" },
      launchMaterialStager: stager,
    }).pipe(Effect.provide(harness.layer));

  it.effect(
    "keeps it when a failure arrives after authorization, while markStopRequested is awaited",
    () =>
      Effect.gen(function* () {
        const ledger = yield* seededWithComplete();
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const admitted: boolean[] = [];
        // The reviewer's interleaving: another path opens an observation after the removal was
        // authorized and records what it received, while the stop awaits its own write.
        harness.markStopRequested.mockImplementation(() =>
          Effect.gen(function* () {
            const fence = yield* ledger.openObservation("run_old", 1_000);
            admitted.push(fence !== undefined);
            yield* ledger.recordStatus("run_old", newerFailure(), Date.now(), fence);
          }),
        );
        const stop = removedStop();
        const outcome = yield* stopWith(ledger, harness, stop);
        expect(outcome).toBe("kept");
        expect(stop).not.toHaveBeenCalled();
        expect(admitted).toEqual([false]);
        const row = ledger.store.rows.get("run_old");
        expect(row?.entry.last).toMatchObject({ complete: false, headN: 8 });
        expect(row?.entry.retained).toBeDefined();
        expect(row?.deletion).toBeUndefined();
      }),
  );

  // Review 9 #9 (decision 28): the stop tells its caller "removing" only once the removal was
  // re-checked and issued, never before a step that could still veto it.
  it.effect("tells its caller the removal began only once it was issued (review 9 #9)", () =>
    Effect.gen(function* () {
      const phasesOf = (veto: boolean) =>
        Effect.gen(function* () {
          const ledger = yield* seededWithComplete();
          const harness = makeHarness({
            workspace: workspaceRow(),
            instance: runtimeInstance({ sourceKind: "capture" }),
            daemon: fakeCaptureDaemon(["unreachable"]).layer,
          });
          if (veto) {
            harness.markStopRequested.mockImplementation(() =>
              ledger.recordStatus("run_old", newerFailure(), Date.now()).pipe(Effect.asVoid),
            );
          }
          const phases: string[] = [];
          const stop = removedStop();
          const outcome = yield* processWorkspaceStopEffect({
            workspaceId: "ws_1",
            runId: "run_old",
            stopReason: "user",
            runtimeAdapters: [
              stubAdapter(stop, async () => ({ state: "exited" as const, exitCode: 75 })),
            ],
            captureDrain: {
              ledger,
              settings,
              budgetMs: 1,
              label: "review 9 #9",
              onPhase: (phase) =>
                Effect.sync(() => {
                  phases.push(
                    phase.kind === "drain-ended" ? `drain-ended:${phase.drain}` : phase.kind,
                  );
                }),
            },
            launchMaterialStager: stager,
          }).pipe(Effect.provide(harness.layer));
          return { outcome, phases, stopped: stop.mock.calls.length };
        });
      const vetoed = yield* phasesOf(true);
      expect(vetoed.outcome).toBe("kept");
      expect(vetoed.stopped).toBe(0);
      expect(vetoed.phases).not.toContain("removing");
      const removed = yield* phasesOf(false);
      expect(removed.outcome).toBe("stopped");
      expect(removed.phases.at(-1)).toBe("removing");
    }),
  );

  it.effect(
    "admits no observation while it removes the runtime, and none once it was removed",
    () =>
      Effect.gen(function* () {
        const ledger = yield* seededWithComplete();
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const admittedDuringRemoval: boolean[] = [];
        const stop = vi.fn(async () => {
          const fence = await Effect.runPromise(ledger.openObservation("run_old", 1_000));
          admittedDuringRemoval.push(fence !== undefined);
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          };
        });
        expect(yield* stopWith(ledger, harness, stop)).toBe("stopped");
        expect(stop).toHaveBeenCalledTimes(2);
        expect(admittedDuringRemoval).toEqual([false, false]);
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleted");
        expect(yield* ledger.openObservation("run_old", 1_000)).toBeUndefined();
        expect(yield* ledger.admitRecovery("run_old", NO_CLAIM)).toBe("deleted");
      }),
  );

  it.effect(
    "gives the removal up when the runtime refused to end the executor, so observations resume",
    () =>
      Effect.gen(function* () {
        const ledger = yield* seededWithComplete();
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async (input): Promise<never> => {
          throw removalRefused(
            new Error(`docker ${input.phase ?? "stop"} failed: Error response from daemon`),
          );
        });
        expect(yield* Effect.flip(stopWith(ledger, harness, stop))).toMatchObject({
          message: expect.stringContaining("docker end failed"),
        });
        // Refused in the `end` phase: nothing of the executor is known ended, nothing is recorded.
        expect(stop).toHaveBeenCalledTimes(1);
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(ledger.store.rows.get("run_old")?.deletion).toBeUndefined();
        expect(yield* ledger.openObservation("run_old", 1_000)).toBeDefined();
      }),
  );

  it.effect(
    "records the removal done when the executor ended but the runtime refused to remove its remains (the remains sweep takes them)",
    () =>
      Effect.gen(function* () {
        const ledger = yield* seededWithComplete();
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async (input) => {
          if (input.phase === "remove") {
            throw removalRefused(new Error("docker rm failed: Error response from daemon"));
          }
          return {
            adapter: "docker" as const,
            resourceId: "container-1",
            outcome: "stopped" as const,
          };
        });
        expect(yield* stopWith(ledger, harness, stop)).toBe("stopped");
        // The executor ENDED under the authorized removal and is recorded stopped: the removal is
        // final (`deleted`: nothing is observed or recovered again), its remains are the sweep's.
        expect(stop).toHaveBeenCalledTimes(2);
        expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_old", stopReason: "user" });
        expect(harness.markRemoved).not.toHaveBeenCalled();
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleted");
        expect(ledger.store.rows.get("run_old")?.observation?.state).toBe("stopped");
        expect(yield* ledger.openObservation("run_old", 1_000)).toBeUndefined();
        expect(yield* ledger.admitRecovery("run_old", NO_CLAIM)).toBe("deleted");
      }),
  );

  // Review 9 #5 (decision 27): a failure that is not the runtime's refusal (a lost reply) may
  // have been acted on: the removal stays issued, and nothing is observed or recovered.
  it.effect(
    "keeps the removal issued when the end fails with an outcome nobody knows (review 9 #5)",
    () =>
      Effect.gen(function* () {
        const ledger = yield* seededWithComplete();
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(async (): Promise<never> => {
          throw new Error("docker stop: socket hang up");
        });
        expect(yield* Effect.flip(stopWith(ledger, harness, stop))).toMatchObject({
          message: expect.stringContaining("socket hang up"),
        });
        expect(stop).toHaveBeenCalledTimes(1);
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleting-issued");
        expect(yield* ledger.openObservation("run_old", 1_000)).toBeUndefined();
        expect(yield* ledger.admitRecovery("run_old", NO_CLAIM)).toBe("deleting");
      }),
  );
});

// Review 8 #7: a removal the runtime was asked to make whose issuer died (its hold lapsed, no
// outcome recorded) stays exclusionary — no FINAL may be asked of the executor under it — and the
// next stop settles it from the runtime before anything else: the executor is still there and the
// evidence the removal was authorized on still stands, so the removal is issued again.
describe("processWorkspaceStopEffect · an issued removal with no recorded outcome (review 8 #7)", () => {
  it.effect(
    "issues it again on the evidence it was authorized on, without asking the daemon anything",
    () =>
      Effect.gen(function* () {
        let clock = 0;
        const ledger = inMemoryCaptureDrainLedger({ now: () => clock });
        yield* ledger.recordStatus("run_old", savedStatus({ headN: 7 }), clock);
        const read = yield* ledger.read("run_old");
        const authorized = yield* ledger.authorizeDeletion(
          "run_old",
          read.readable ? (read.entry?.evidenceVersion ?? 0) : -1,
        );
        if (authorized.kind !== "authorized") {
          throw new Error(authorized.kind);
        }
        expect(yield* ledger.issueDeletion("run_old", authorized.ticket)).toBe(true);
        // Its issuer died mid-call: the hold lapses with nothing recorded.
        clock += 121_000;
        const daemon = fakeCaptureDaemon([savedStatus({ headN: 9 })]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance(),
          captureSourced: true,
          daemon: daemon.layer,
        });
        const stop = removedStop();
        const outcome = yield* processWorkspaceStopEffect({
          workspaceId: "ws_1",
          runId: "run_old",
          stopReason: "expired",
          runtimeAdapters: [stubAdapter(stop, async () => ({ state: "running" }))],
          captureDrain: {
            ledger,
            settings: {
              pollIntervalMs: 1,
              stallWindowMs: 30,
              unreachableWindowMs: 30,
              requestTimeoutMs: 1_000,
            },
            budgetMs: 1_000,
            label: "test reaper",
          },
        }).pipe(Effect.provide(harness.layer));
        expect(outcome).toBe("stopped");
        expect(stop).toHaveBeenCalledTimes(2);
        expect(daemon.calls).toEqual([]);
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleted");
        expect(ledger.store.rows.get("run_old")?.entry.last?.headN).toBe(7);
      }),
  );
});

// What a runtime declares to the shared stop (`RuntimeAdapter.stopRequestBeforeDrain`,
// `reportsMissingAsLost`, and a removal it marks `removalPending`). Boat alone declares them;
// each case is run for a runtime that declares it and for one that does not, whose stop is
// exactly what it was.
/** A runtime that keeps no remains (one `stop` call), with whatever it declares. */
const adapterOf = (
  declared: Pick<RuntimeAdapter, "stopRequestBeforeDrain" | "reportsMissingAsLost">,
  stop: RuntimeAdapter["stop"],
  inspect: NonNullable<RuntimeAdapter["inspect"]>,
): RuntimeAdapter => ({
  // Addressed like a Docker executor (the fake daemon answers it), stopped in one call.
  id: "docker",
  supports: () => ({ supported: true }),
  launch: async () => {
    throw new Error("not used in stop tests");
  },
  stop,
  inspect,
  ...declared,
});
const stoppedInOneCall = async () => ({
  adapter: "docker" as const,
  resourceId: "container-1",
  outcome: "stopped" as const,
});

describe("processWorkspaceStopEffect · what a runtime declares to the shared stop", () => {
  const settings: CaptureDrainSettings = {
    pollIntervalMs: 1,
    stallWindowMs: 30,
    unreachableWindowMs: 30,
    requestTimeoutMs: 1_000,
  };
  const stopOf = (
    harness: Harness,
    adapter: RuntimeAdapter,
    ledger: CaptureDrainLedger,
    logger?: Logger.Logger<unknown, void>,
  ) =>
    processWorkspaceStopEffect({
      workspaceId: "ws_1",
      runId: "run_old",
      stopReason: "user",
      runtimeAdapters: [adapter],
      captureDrain: { ledger, settings, budgetMs: 1_000, label: "declarations" },
    }).pipe(
      Effect.provide(harness.layer),
      logger === undefined ? (effect) => effect : Effect.provide(Logger.layer([logger])),
    );

  it.effect.each([
    [
      "before anything is asked of the executor, for a runtime that declares it",
      { stopRequestBeforeDrain: true },
      ["stop-requested", "inspect", "adapter-stop"],
    ],
    [
      "at the removal, as always, for one that does not",
      {},
      ["inspect", "stop-requested", "adapter-stop"],
    ],
  ] as const)("records the stop request %s", ([_name, declared, expected]) =>
    Effect.gen(function* () {
      const order: string[] = [];
      const harness = makeHarness({
        workspace: workspaceRow(),
        instance: runtimeInstance({ sourceKind: "capture" }),
        daemon: fakeCaptureDaemon([savedStatus()]).layer,
      });
      harness.markStopRequested.mockImplementation(() =>
        Effect.sync(() => {
          // Recorded once more at the removal (idempotent in the repository): the first is the one.
          if (!order.includes("stop-requested")) order.push("stop-requested");
        }),
      );
      const adapter = adapterOf(
        declared,
        async () => {
          order.push("adapter-stop");
          return stoppedInOneCall();
        },
        async () => {
          order.push("inspect");
          return { state: "running" };
        },
      );
      expect(yield* stopOf(harness, adapter, inMemoryCaptureDrainLedger())).toBe("stopped");
      expect(order).toEqual(expected);
      expect(harness.markStopRequested).toHaveBeenCalledWith({
        runId: "run_old",
        stopReason: "user",
      });
    }),
  );

  it.effect(
    "keeps the stop request it recorded before the drain when the drain keeps the executor",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          // Empty and never confirmed complete: kept.
          daemon: fakeCaptureDaemon([captureStatus({ pending: 0 })]).layer,
        });
        const stop = vi.fn<RuntimeAdapter["stop"]>(stoppedInOneCall);
        const adapter = adapterOf({ stopRequestBeforeDrain: true }, stop, async () => ({
          state: "running",
        }));
        expect(yield* stopOf(harness, adapter, inMemoryCaptureDrainLedger())).toBe("kept");
        expect(harness.markStopRequested).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(harness.markStopped).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "answers draining, with no error and nothing recorded stopped, when the runtime accepted the removal and has not finished it, and the next call finishes it without another drain",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([savedStatus({ headN: 7 })]);
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: daemon.layer,
        });
        let clock = 1_000_000;
        const ledger = inMemoryCaptureDrainLedger({ now: () => clock });
        const stop = vi
          .fn<RuntimeAdapter["stop"]>()
          .mockImplementationOnce(async () => {
            throw removalPending(new Error("the provider is still deleting it"));
          })
          .mockImplementation(stoppedInOneCall);
        const adapter = adapterOf({}, stop, async () => ({ state: "running" }));
        const levels: string[] = [];
        const recorder = Logger.make(({ logLevel }) => {
          levels.push(logLevel);
        });

        expect(yield* stopOf(harness, adapter, ledger, recorder)).toBe("draining");
        expect(levels).not.toContain("Error");
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(harness.markRemoved).not.toHaveBeenCalled();
        expect(harness.setWorkspaceStatus).not.toHaveBeenCalled();
        // The removal stays issued and exclusionary, its hold ended: exactly as an unknown outcome.
        const pending = ledger.store.rows.get("run_old");
        expect(pending?.deletion?.state).toBe("deleting-issued");
        expect(pending?.deletion?.expiresAtMs).toBeLessThanOrEqual(clock);
        expect(yield* ledger.openObservation("run_old", 1_000)).toBeUndefined();
        expect(yield* ledger.admitRecovery("run_old", NO_CLAIM)).toBe("deleting");
        expect(pending?.observation).toMatchObject({ state: "stop-failed" });
        expect(pending?.observation?.detail).toContain(
          "accepted the removal and has not finished it",
        );

        // The next sweep: the runtime still has it, the evidence stands, the removal is issued again.
        clock += 30_000;
        const asked = daemon.calls.length;
        expect(yield* stopOf(harness, adapter, ledger)).toBe("stopped");
        expect(daemon.calls).toHaveLength(asked);
        expect(stop).toHaveBeenCalledTimes(2);
        expect(harness.markStopped).toHaveBeenCalledTimes(1);
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleted");
        expect(ledger.store.rows.get("run_old")?.observation?.state).toBe("stopped");
      }),
  );

  it.effect(
    "still fails a stop whose removal ended with an outcome nobody knows, and logs it",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon([savedStatus()]).layer,
        });
        const ledger = inMemoryCaptureDrainLedger();
        const levels: string[] = [];
        const recorder = Logger.make(({ logLevel }) => {
          levels.push(logLevel);
        });
        const adapter = adapterOf(
          {},
          async (): Promise<never> => {
            throw new Error("socket hang up");
          },
          async () => ({ state: "running" }),
        );
        expect(yield* Effect.flip(stopOf(harness, adapter, ledger, recorder))).toMatchObject({
          message: expect.stringContaining("socket hang up"),
        });
        expect(levels).toContain("Error");
        expect(ledger.store.rows.get("run_old")?.deletion?.state).toBe("deleting-issued");
        expect(ledger.store.rows.get("run_old")?.observation?.state).toBe("stop-failed");
      }),
  );

  it.effect(
    "leaves an owner's discard standing, unrecorded as done, while the runtime has not finished the removal",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
        });
        const ledger = inMemoryCaptureDrainLedger();
        const row = ledger.store.rows;
        yield* ledger
          .claim("run_old")
          .pipe(
            Effect.flatMap((claim) =>
              claim === undefined ? Effect.void : ledger.release("run_old", claim.token),
            ),
          );
        const seeded = row.get("run_old");
        if (seeded === undefined) throw new Error("missing drain row");
        seeded.entry = { ...seeded.entry, discardRequested: { atMs: 1, by: "user_1" } };
        const stop = vi
          .fn<RuntimeAdapter["stop"]>()
          .mockImplementationOnce(async () => {
            throw removalPending(new Error("the provider is still deleting it"));
          })
          .mockImplementation(stoppedInOneCall);
        const adapter = adapterOf({}, stop, async () => ({ state: "running" }));
        expect(yield* stopOf(harness, adapter, ledger)).toBe("draining");
        expect(row.get("run_old")?.observation?.state).not.toBe("discarded");
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(yield* stopOf(harness, adapter, ledger)).toBe("stopped");
        expect(row.get("run_old")?.observation?.state).toBe("discarded");
      }),
  );

  it.effect.each([
    ["lost, for a runtime that declares it", { reportsMissingAsLost: true }, "gone"],
    ["stopped, as always, for one that does not", {}, "stopped"],
  ] as const)(
    "reports an executor the runtime no longer has, with nothing on record that its work was saved, as %s",
    ([_name, declared, state]) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const ledger = inMemoryCaptureDrainLedger();
        const stop = vi.fn<RuntimeAdapter["stop"]>(stoppedInOneCall);
        const adapter = adapterOf(declared, stop, async () => ({ state: "missing" }));
        expect(yield* stopOf(harness, adapter, ledger)).toBe("stopped");
        // The runtime is still asked: it only cleans up what the executor held.
        expect(stop).toHaveBeenCalledTimes(1);
        expect(harness.markStopped).toHaveBeenCalledTimes(1);
        const observation = ledger.store.rows.get("run_old")?.observation;
        expect(observation?.state).toBe(state);
        expect(observation?.detail).toContain(
          state === "gone"
            ? "nothing on record says its work was saved"
            : "nothing of the executor was left",
        );
      }),
  );

  it.effect(
    "keeps a run stopped when recovery removed its executor on recorded evidence and a racing stop then finds it missing (SLNT-968)",
    () =>
      Effect.gen(function* () {
        // A Boat launch that never reached its guest: recovery finds nothing to save, deletes the VM
        // and records the run `stopped`. Boat withdraws the VM at once, so a stop that read the run
        // before recovery marked it stopped finds it missing, and a runtime that reports missing as
        // lost weighs only the ledger's evidence: `gone`. It must not replace recovery's `stopped`.
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const ledger = inMemoryCaptureDrainLedger();
        const recovered =
          "the retained executor was removed: its recovery boot found nothing to save";
        const adapter = adapterOf({ reportsMissingAsLost: true }, stoppedInOneCall, async () => {
          // Recovery's write lands after the stop read the run and before it reads the runtime.
          await Effect.runPromise(
            ledger.observe("run_old", {
              state: removalState("nothing-to-save"),
              detail: recovered,
            }),
          );
          return { state: "missing" };
        });
        expect(yield* stopOf(harness, adapter, ledger)).toBe("stopped");
        expect(ledger.store.rows.get("run_old")?.observation).toEqual({
          state: "stopped",
          detail: recovered,
        });
      }),
  );

  it.effect.each([
    ["a runtime that declares it", { reportsMissingAsLost: true }],
    ["one that does not", {}],
  ] as const)(
    "reports an executor the runtime no longer has as stopped when its final flush was observed complete, for %s",
    ([_name, declared]) =>
      Effect.gen(function* () {
        const harness = makeHarness({
          workspace: workspaceRow(),
          instance: runtimeInstance({ sourceKind: "capture" }),
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const ledger = inMemoryCaptureDrainLedger();
        yield* ledger.recordStatus("run_old", savedStatus({ headN: 7 }), 1);
        const adapter = adapterOf(declared, stoppedInOneCall, async () => ({ state: "missing" }));
        expect(yield* stopOf(harness, adapter, ledger)).toBe("stopped");
        const observation = ledger.store.rows.get("run_old")?.observation;
        expect(observation?.state).toBe("stopped");
        expect(observation?.detail).toContain("its daemon reported the final flush complete");
      }),
  );
});
