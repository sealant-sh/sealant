/**
 * Unit tests for the runtime exit reconciler. The properties that matter: an exited or vanished
 * runtime is recorded through the fenced `markExited` write with the exit code in the message,
 * its remains are removed and its staged launch material dropped; a fenced-out write (a stop got
 * there first, or a relaunch replaced the resource) touches nothing; adapters without `inspect`
 * and running instances are left alone; an exit event reconciles only the named resource, and
 * only after the grace window.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import {
  WorkspaceAttemptRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceAttemptRepoService,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeLaunchRepoService,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { attemptSnapshotRow, sourceSpec } from "@sealant/db/testing/rows";
import { Effect, Layer, Logger } from "effect";
import { TestClock } from "effect/testing";

import type { LaunchMaterialStager } from "../runtime/launch-material.js";
import { effectCalls, effectOptionalCalls } from "../runtime/runtime-adapter.fixture.js";
import {
  removalPending,
  scopedExitWatch,
  type RuntimeAdapter,
  type RuntimeAdapterExitWatchInput,
  type RuntimeAdapterInspectResult,
} from "../runtime/runtime-adapter.js";
import { adapterFail } from "../runtime/runtime-call.js";
import { SealantRuntime, TransportError } from "../sealantd/runtime/service.js";
import { ConnectMaterialError } from "../sealantd/runtime/service.js";
import type { SealantTargetDerivationOptions } from "../sealantd/target.js";
import { captureStatus, fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import { inMemoryCaptureDrainLedger } from "./capture-drain.js";
import { reconcileRuntimeExitsEffect, watchRuntimeExitsEffect } from "./reconcile-runtime-exits.js";

const runtimeInstance = (
  overrides: Partial<WorkspaceRuntimeInstance> = {},
): WorkspaceRuntimeInstance => ({
  imageScope: null,
  publication: null,
  publicationId: null,
  runId: "run_1",
  status: "ready",
  adapter: "docker",
  resourceId: "container-1",
  reference: "sealant-run-1",
  endpoint: null,
  errorCode: null,
  errorMessage: null,
  stopReason: null,
  launchCredentialInjections: null,
  launchedAt: new Date("2026-09-01T00:00:00.000Z"),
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
  sourceKind: null,
  createdAt: new Date("2026-09-01T00:00:00.000Z"),
  updatedAt: new Date("2026-09-01T00:00:00.000Z"),
  ...overrides,
});

interface Harness {
  readonly repo: WorkspaceRuntimeInstanceRepoService;
  readonly markExited: ReturnType<typeof vi.fn>;
  readonly markStopped: ReturnType<typeof vi.fn>;
  readonly markRemoved: ReturnType<typeof vi.fn>;
  readonly listStoppedWithRemains: ReturnType<typeof vi.fn>;
  readonly layer: Layer.Layer<
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
    | WorkspaceAttemptRepo
    | SealantRuntime
  >;
}

/** What dialling a daemon that is not there fails with. */
const unreachableDaemon = (operation: "connect" | "openForward") =>
  new TransportError({ operation, message: "no daemon answers in this test", cause: undefined });

const makeHarness = (input: {
  readonly instances: readonly WorkspaceRuntimeInstance[];
  /** What `markExited` answers; default = the updated row (the fence let the write through). */
  readonly exitedRow?: (runId: string) => WorkspaceRuntimeInstance | undefined;
  /** The runs' stored blueprints name a capture source (default: a git source). */
  readonly captureSourced?: boolean;
  /** No attempt snapshot at all (and the rows record no source kind). */
  readonly snapshotMissing?: boolean;
  /** The daemon the drain dials; default = one that must never be dialled. */
  readonly daemon?: Layer.Layer<SealantRuntime>;
  /** Ended capture executors nothing settled (`listUnsettledCaptureExecutors`). */
  readonly unsettled?: readonly WorkspaceRuntimeInstance[];
  /** Stopped executors whose removal nobody recorded (`listStoppedWithRemains`). */
  readonly stoppedWithRemains?: readonly WorkspaceRuntimeInstance[];
}): Harness => {
  const markExited = vi.fn((request: { runId: string; resourceId: string; errorMessage: string }) =>
    Effect.succeed(
      input.exitedRow === undefined
        ? runtimeInstance({ runId: request.runId, status: "failed" })
        : input.exitedRow(request.runId),
    ),
  );
  const markStopped = vi.fn((request: { runId: string; stopReason: string }) =>
    Effect.succeed(runtimeInstance({ runId: request.runId, status: "stopped" })),
  );
  const markRemoved = vi.fn((_request: { runId: string; resourceId: string }) => Effect.void);
  const listStoppedWithRemains = vi.fn(
    (_request: { adapters: readonly string[]; olderThanMs: number; limit: number }) =>
      Effect.succeed(input.stoppedWithRemains ?? []),
  );
  const repo: WorkspaceRuntimeInstanceRepoService &
    WorkspaceRuntimeLaunchRepoService &
    WorkspaceRuntimeRemainsRepoService = {
    upsertRuntimeInstance: () => Effect.die("unused"),
    markExited,
    markStopped,
    getRuntimeInstanceByRunId: () => Effect.die("unused"),
    listRuntimeInstancesByRunIds: () => Effect.die("unused"),
    listRunningInstances: () => Effect.succeed(input.instances),
    listRetainedLaunches: () => Effect.succeed([]),
    listStrandedLaunches: () => Effect.succeed([]),
    adoptStrandedLaunch: () => Effect.succeed(undefined),
    listUnidentifiedStrandedLaunches: () => Effect.succeed([]),
    identifyStrandedLaunch: () => Effect.succeed(undefined),
    failLostLaunch: () => Effect.succeed(undefined),
    renewLaunchLease: () => Effect.succeed(false),
    listPreservationCandidates: () => Effect.succeed([]),
    preemptLaunch: () => Effect.succeed(undefined),
    listUnsettledCaptureExecutors: () => Effect.succeed(input.unsettled ?? []),
    listStoppedWithRemains,
    markStopRequested: () => Effect.void,
    markRemoved,
    recordHostVmDisk: () => Effect.die("unused"),
    listHostVmBaseImages: () => Effect.succeed([]),
    markCaptureClaimed: () => Effect.void,
  };
  const attempts = fakeService<WorkspaceAttemptRepoService>({
    getAttemptSnapshotByRunId: () =>
      Effect.succeed(
        input.snapshotMissing === true
          ? undefined
          : attemptSnapshotRow({
              blueprintPayload: sourceSpec(input.captureSourced === true ? "capture" : "git"),
            }),
      ),
  });
  return {
    repo,
    markExited,
    markStopped,
    markRemoved,
    listStoppedWithRemains,
    layer: Layer.mergeAll(
      Layer.mergeAll(
        Layer.succeed(WorkspaceRuntimeInstanceRepo, repo),
        Layer.succeed(WorkspaceRuntimeLaunchRepo, repo),
        Layer.succeed(WorkspaceRuntimeRemainsRepo, repo),
      ),
      Layer.succeed(WorkspaceAttemptRepo, attempts),
      // No daemon answers: a dial fails as an unreachable one does.
      input.daemon ??
        Layer.succeed(SealantRuntime, {
          connect: () => Effect.fail(unreachableDaemon("connect")),
          openForwardConnection: () => Effect.fail(unreachableDaemon("openForward")),
        }),
    ),
  };
};

const stubAdapter = (input: {
  readonly id?: RuntimeAdapter["id"];
  readonly inspections?: ReadonlyMap<string, RuntimeAdapterInspectResult>;
  readonly watch?: (handlers: RuntimeAdapterExitWatchInput) => void;
}) => {
  const inspect = vi.fn(async (request: { resourceId: string }) => {
    const inspection = input.inspections?.get(request.resourceId);
    if (inspection === undefined) {
      throw new Error(`no inspection scripted for ${request.resourceId}`);
    }
    return inspection;
  });
  const stop = vi.fn(async (request: { resourceId: string }) => ({
    adapter: input.id ?? ("docker" as const),
    resourceId: request.resourceId,
    outcome: "stopped" as const,
  }));
  const close = vi.fn();
  const adapter: RuntimeAdapter = {
    id: input.id ?? "docker",
    supports: () => ({ supported: true }),
    ...effectCalls({
      launch: async () => {
        throw new Error("not used");
      },
      stop,
    }),

    ...(input.inspections === undefined ? {} : effectOptionalCalls({ inspect })),
    ...(input.watch === undefined
      ? {}
      : {
          watchExits: (handlers: RuntimeAdapterExitWatchInput) =>
            scopedExitWatch(() => {
              input.watch?.(handlers);
              return { close };
            }),
        }),
  };
  return { adapter, inspect, stop, close };
};

const fakeStager = () => {
  const removeAll = vi.fn(async () => undefined);
  const stager: LaunchMaterialStager = {
    stage: () => Promise.reject(new Error("unused")),
    removeSecretEnv: async () => undefined,
    removeAll,
  };
  return { stager, removeAll };
};

describe("reconcileRuntimeExitsEffect", () => {
  it.effect(
    "records an exited runtime as failed with its exit code, then removes its remains and staged material",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({ instances: [runtimeInstance()] });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([
            [
              "container-1",
              {
                state: "exited",
                exitCode: 137,
                detail: "status: exited, exitCode: 137\nLogs:\nbye",
              },
            ],
          ]),
        });
        const { stager, removeAll } = fakeStager();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: stager,
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(1);
        expect(harness.markExited).toHaveBeenCalledWith({
          runId: "run_1",
          resourceId: "container-1",
          errorMessage:
            "Workspace runtime 'sealant-run-1' exited on its own (exitCode: 137). status: exited, exitCode: 137\nLogs:\nbye",
        });
        expect(stop).toHaveBeenCalledWith({
          resourceId: "container-1",
          reference: "sealant-run-1",
        });
        expect(harness.markRemoved).toHaveBeenCalledWith({
          runId: "run_1",
          resourceId: "container-1",
        });
        expect(removeAll).toHaveBeenCalledWith("run_1");
      }),
  );

  describe("the remains of stopped executors whose removal nobody recorded", () => {
    const stoppedRow = runtimeInstance({
      runId: "run_stopped",
      status: "stopped",
      stopReason: "user",
      resourceId: "container-stopped",
      reference: "sealant-run-stopped",
      finishedAt: new Date("2026-09-01T00:00:00.000Z"),
    });

    it.effect(
      "asks the runtime for the remove phase by resource id and reference, records the removal, and drops the staged material",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [], stoppedWithRemains: [stoppedRow] });
          const { adapter, stop } = stubAdapter({});
          const keeping: RuntimeAdapter = { ...adapter, keepsRemains: true };
          const { stager, removeAll } = fakeStager();

          yield* reconcileRuntimeExitsEffect({
            runtimeAdapters: [keeping],
            launchMaterialStager: stager,
          }).pipe(Effect.provide(harness.layer));

          // The record authorizes the removal: stopped instances of a runtime that keeps remains,
          // left for the grace, at most a page per sweep (the repo excludes retained ones).
          expect(harness.listStoppedWithRemains).toHaveBeenCalledWith({
            adapters: ["docker"],
            olderThanMs: 5 * 60_000,
            limit: 20,
          });
          expect(stop).toHaveBeenCalledWith({
            resourceId: "container-stopped",
            reference: "sealant-run-stopped",
            phase: "remove",
          });
          expect(harness.markRemoved).toHaveBeenCalledWith({
            runId: "run_stopped",
            resourceId: "container-stopped",
          });
          expect(removeAll).toHaveBeenCalledWith("run_stopped");
          // Nothing of the crash path ran for it: it is no `ready` instance.
          expect(harness.markExited).not.toHaveBeenCalled();
          expect(harness.markStopped).not.toHaveBeenCalled();
        }),
    );

    it.effect(
      "leaves the removal unrecorded when the runtime's removal failed, for the next sweep",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [], stoppedWithRemains: [stoppedRow] });
          const { adapter } = stubAdapter({});
          const failing: RuntimeAdapter = {
            ...adapter,
            keepsRemains: true,
            stop: () => adapterFail("Error response from daemon: device or resource busy"),
          };

          yield* reconcileRuntimeExitsEffect({ runtimeAdapters: [failing] }).pipe(
            Effect.provide(harness.layer),
          );

          expect(harness.markRemoved).not.toHaveBeenCalled();
        }),
    );

    it.effect("never runs on the check of one named resource", () =>
      Effect.gen(function* () {
        const harness = makeHarness({ instances: [], stoppedWithRemains: [stoppedRow] });
        const { adapter, stop } = stubAdapter({});
        const keeping: RuntimeAdapter = { ...adapter, keepsRemains: true };

        yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [keeping],
          resourceIds: ["container-1"],
        }).pipe(Effect.provide(harness.layer));

        expect(harness.listStoppedWithRemains).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      }),
    );

    it.effect("never looks for the remains of a runtime that keeps none", () =>
      Effect.gen(function* () {
        const harness = makeHarness({ instances: [], stoppedWithRemains: [stoppedRow] });
        const { adapter, stop } = stubAdapter({});

        yield* reconcileRuntimeExitsEffect({ runtimeAdapters: [adapter] }).pipe(
          Effect.provide(harness.layer),
        );

        // Kubernetes, MicroVM, Cloudflare: one stop call removed everything, as always.
        expect(harness.listStoppedWithRemains).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      }),
    );
  });

  it.effect("records a runtime the daemon no longer knows as gone", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ instances: [runtimeInstance()] });
      const { adapter, stop } = stubAdapter({
        inspections: new Map([["container-1", { state: "missing" }]]),
      });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: fakeStager().stager,
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(1);
      expect(harness.markExited.mock.calls[0]?.[0]).toMatchObject({
        runId: "run_1",
        errorMessage: expect.stringMatching(/^Workspace runtime 'sealant-run-1' is gone/),
      });
      expect(stop).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("leaves running instances alone and skips adapters that cannot inspect", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [
          runtimeInstance({ runId: "run_docker", resourceId: "container-1" }),
          runtimeInstance({ runId: "run_cf", adapter: "cloudflare", resourceId: "cf-1" }),
        ],
      });
      const docker = stubAdapter({
        inspections: new Map([["container-1", { state: "running" }]]),
      });
      const cloudflare = stubAdapter({ id: "cloudflare" });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [docker.adapter, cloudflare.adapter],
        launchMaterialStager: fakeStager().stager,
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(0);
      expect(docker.inspect).toHaveBeenCalledWith({ resourceId: "container-1" });
      expect(harness.markExited).not.toHaveBeenCalled();
      expect(docker.stop).not.toHaveBeenCalled();
      expect(cloudflare.stop).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "touches nothing when the fenced write is refused (a stop or relaunch got there first)",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          instances: [runtimeInstance()],
          exitedRow: () => undefined,
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([["container-1", { state: "exited", exitCode: 0, detail: "done" }]]),
        });
        const { stager, removeAll } = fakeStager();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: stager,
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(0);
        expect(harness.markExited).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(removeAll).not.toHaveBeenCalled();
      }),
  );

  it.effect("inspects only the named resources when an exit event narrows the sweep", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [
          // Git-sourced: this reconciler has no capture drain (a capture source is left alone).
          runtimeInstance({ runId: "run_1", resourceId: "container-1", sourceKind: "git" }),
          runtimeInstance({ runId: "run_2", resourceId: "container-2", sourceKind: "git" }),
        ],
      });
      const { adapter, inspect } = stubAdapter({
        inspections: new Map([
          ["container-1", { state: "running" }],
          ["container-2", { state: "exited", exitCode: 9, detail: "killed" }],
        ]),
      });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        resourceIds: ["container-2"],
        launchMaterialStager: fakeStager().stager,
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(1);
      expect(inspect).toHaveBeenCalledTimes(1);
      expect(inspect).toHaveBeenCalledWith({ resourceId: "container-2" });
      expect(harness.markExited.mock.calls.map(([input]) => input.runId)).toEqual(["run_2"]);
    }),
  );

  it.effect("keeps sweeping when one inspect fails", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [
          runtimeInstance({ runId: "run_k8s", adapter: "k8s", resourceId: "pod-1" }),
          runtimeInstance({ runId: "run_docker", adapter: "docker", resourceId: "container-1" }),
        ],
      });
      // No inspection scripted for pod-1: the stub rejects, as an unreachable apiserver would.
      const k8s = stubAdapter({ id: "k8s", inspections: new Map() });
      const docker = stubAdapter({
        inspections: new Map([["container-1", { state: "exited", exitCode: 2, detail: "x" }]]),
      });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [k8s.adapter, docker.adapter],
        launchMaterialStager: fakeStager().stager,
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(1);
      expect(harness.markExited.mock.calls.map(([input]) => input.runId)).toEqual(["run_docker"]);
    }),
  );
});

describe("reconcileRuntimeExitsEffect · drain before removal", () => {
  const settings = {
    pollIntervalMs: 1,
    stallWindowMs: 30,
    unreachableWindowMs: 30,
    requestTimeoutMs: 1_000,
  };
  const exited = new Map<string, RuntimeAdapterInspectResult>([
    ["container-1", { state: "exited", exitCode: 1, detail: "reported dead" }],
  ]);

  it.effect(
    "records a capture-sourced exit whose daemon does not answer, and keeps its remains",
    () =>
      Effect.gen(function* () {
        // Review 2 #2: sealantd exited 75 on its own (a plain `docker stop`, its own shutdown FINAL
        // failing its uploads) before any drain reached it. The exit is recorded; nothing proves the
        // staged captures on its disk saved, so the remains are kept.
        const daemon = fakeCaptureDaemon(["unreachable"]);
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: daemon.layer,
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([["container-1", { state: "exited", exitCode: 75 }]]),
        });
        const { stager, removeAll } = fakeStager();
        const ledger = inMemoryCaptureDrainLedger();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(1);
        expect(daemon.connect).toHaveBeenCalledTimes(1);
        expect(harness.markExited).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(removeAll).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "removes the remains of a capture-sourced exit the daemon confirmed saved before it ended",
    () =>
      Effect.gen(function* () {
        const ledger = inMemoryCaptureDrainLedger();
        ledger.store.rows.set("run_1", {
          entry: {
            lastProgressAt: Date.now() - 1_000,
            last: captureStatus({ pending: 0, complete: true }),
            unreachableSince: undefined,
            keptLogged: false,
            silentLogged: false,
          },
          observation: { state: "saved", detail: "final flush complete" },
          owner: undefined,
          expiresAt: undefined,
        });
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const { adapter, stop } = stubAdapter({ inspections: exited });

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(1);
        expect(stop).toHaveBeenCalledTimes(1);
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "drains a runtime reported ended whose daemon still answers, then records and removes it",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([
          captureStatus({ pending: 2 }),
          captureStatus({ pending: 2 }),
          savedStatus({ uploadedBytes: 4 }),
        ]);
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: daemon.layer,
        });
        const { adapter, stop } = stubAdapter({ inspections: exited });

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger: inMemoryCaptureDrainLedger(), settings },
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(1);
        expect(daemon.calls).toEqual(["status", "flush", "status"]);
        expect(stop).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect(
    "records what its probe of the daemon read as evidence about the executor (review 5 #3)",
    () =>
      Effect.gen(function* () {
        const probed = captureStatus({ pending: 4, complete: false, incompleteReason: "changed" });
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: fakeCaptureDaemon([probed, "unreachable"]).layer,
        });
        const { adapter, stop } = stubAdapter({ inspections: exited });
        const ledger = inMemoryCaptureDrainLedger();

        yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(ledger.store.rows.get("run_1")?.entry.last).toEqual(probed);
        expect(stop).not.toHaveBeenCalled();
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("leaves a runtime whose daemon answers but whose queue stalled untouched", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [runtimeInstance()],
        captureSourced: true,
        daemon: fakeCaptureDaemon([captureStatus({ pending: 5 })]).layer,
      });
      const { adapter, stop } = stubAdapter({ inspections: exited });
      const { stager, removeAll } = fakeStager();

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: stager,
        captureDrain: { ledger: inMemoryCaptureDrainLedger(), settings },
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(0);
      expect(harness.markExited).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
      expect(removeAll).not.toHaveBeenCalled();
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "drains a runtime whose source nothing records before recording its exit (fail closed)",
    () =>
      Effect.gen(function* () {
        // No source kind on the row and no attempt snapshot: the daemon still answers, so the runtime
        // is not dead. Unknown is treated as capture-sourced — drained, and left alone while the
        // queue cannot be confirmed saved.
        const daemon = fakeCaptureDaemon([captureStatus({ pending: 3 })]);
        const harness = makeHarness({
          instances: [runtimeInstance()],
          snapshotMissing: true,
          daemon: daemon.layer,
        });
        const { adapter, stop } = stubAdapter({ inspections: exited });

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger: inMemoryCaptureDrainLedger(), settings },
        }).pipe(Effect.provide(harness.layer));

        expect(daemon.calls[0]).toBe("status");
        expect(daemon.calls).toContain("flush");
        expect(recorded).toBe(0);
        expect(harness.markExited).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      }),
  );

  it.effect("records a planned stop's exit as stopped, never failed", () =>
    Effect.gen(function* () {
      // End to end: a lifecycle stop drained (saved), asked Docker to stop, and the exit event
      // reached the reconciler first — which recorded the planned stop `failed`.
      const ledger = inMemoryCaptureDrainLedger();
      ledger.store.rows.set("run_1", {
        entry: {
          lastProgressAt: Date.now() - 1_000,
          last: captureStatus({ pending: 0, complete: true }),
          unreachableSince: undefined,
          keptLogged: false,
          silentLogged: false,
        },
        observation: { state: "saved", detail: "final flush complete" },
        owner: undefined,
        expiresAt: undefined,
      });
      const harness = makeHarness({
        instances: [runtimeInstance({ stopReason: "user" })],
        captureSourced: true,
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const { adapter } = stubAdapter({ inspections: exited });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: fakeStager().stager,
        captureDrain: { ledger, settings },
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(1);
      expect(harness.markExited).not.toHaveBeenCalled();
      expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_1", stopReason: "user" });
    }),
  );

  it.effect(
    "records the exit but keeps the remains of an executor that ended after an unconfirmed final flush",
    () =>
      Effect.gen(function* () {
        // A drain reached the daemon (FINAL flush answered, not complete); the daemon then exited
        // (75) with its staging on disk. The container exited; its disk is the only copy.
        const ledger = inMemoryCaptureDrainLedger();
        ledger.store.rows.set("run_1", {
          entry: {
            lastProgressAt: Date.now() - 1_000,
            last: captureStatus({ pending: 1, complete: false, incompleteReason: "ship-failed" }),
            unreachableSince: undefined,
            keptLogged: true,
            silentLogged: false,
          },
          observation: { state: "kept", detail: "not saved · not confirmed" },
          owner: undefined,
          expiresAt: undefined,
        });
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const { adapter, stop } = stubAdapter({ inspections: exited });
        const { stager, removeAll } = fakeStager();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(1);
        expect(harness.markExited).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
        expect(removeAll).not.toHaveBeenCalled();
      }),
  );

  it.effect("reports a running runtime with a failed guest service and never removes it", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ instances: [runtimeInstance({ adapter: "microvm" })] });
      const { adapter, stop } = stubAdapter({
        id: "microvm",
        inspections: new Map([
          [
            "container-1",
            { state: "running", detail: "Guest-local Docker failed in the MicroVM (exited)." },
          ],
        ]),
      });

      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: fakeStager().stager,
      }).pipe(Effect.provide(harness.layer));

      expect(recorded).toBe(0);
      expect(harness.markExited).not.toHaveBeenCalled();
      expect(stop).not.toHaveBeenCalled();
    }),
  );
});

/** A ledger whose retention write fails (the database refused it), as the DB ledger reports. */
const failingRetention = () => {
  const ledger = inMemoryCaptureDrainLedger();
  const markRetained = vi.fn(() => Effect.succeed(false));
  return { ledger: { ...ledger, markRetained }, markRetained };
};

describe("reconcileRuntimeExitsEffect · without a capture drain (review 5 #12)", () => {
  it.effect(
    "leaves a capture-sourced exit untouched: an omitted option is no evidence its disk was saved",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          instances: [runtimeInstance({ sourceKind: "capture" })],
          captureSourced: true,
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([["container-1", { state: "exited", exitCode: 75 }]]),
        });
        const { stager, removeAll } = fakeStager();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: stager,
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(0);
        expect(harness.markExited).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
        expect(removeAll).not.toHaveBeenCalled();
      }),
  );

  it.effect("leaves an exit whose source nothing records", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ instances: [runtimeInstance()], snapshotMissing: true });
      const { adapter, stop } = stubAdapter({
        inspections: new Map([["container-1", { state: "exited", exitCode: 1 }]]),
      });
      const { stager } = fakeStager();
      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: stager,
      }).pipe(Effect.provide(harness.layer));
      expect(recorded).toBe(0);
      expect(stop).not.toHaveBeenCalled();
    }),
  );

  it.effect("still records and removes a git-sourced exit", () =>
    Effect.gen(function* () {
      const harness = makeHarness({ instances: [runtimeInstance({ sourceKind: "git" })] });
      const { adapter, stop } = stubAdapter({
        inspections: new Map([["container-1", { state: "exited", exitCode: 1 }]]),
      });
      const { stager } = fakeStager();
      const recorded = yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: stager,
      }).pipe(Effect.provide(harness.layer));
      expect(recorded).toBe(1);
      expect(stop).toHaveBeenCalledTimes(1);
    }),
  );
});

describe("reconcileRuntimeExitsEffect · an ended executor near its deadline is reported as observed (review 5 #7)", () => {
  const settings = {
    pollIntervalMs: 1,
    stallWindowMs: 1_000,
    unreachableWindowMs: 1_000,
    requestTimeoutMs: 100,
  };
  const reconcileLogging = (deadline: Date, inspection: RuntimeAdapterInspectResult) =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const logger = Logger.layer([
        Logger.make(({ message }) => {
          lines.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
        }),
      ]);
      const harness = makeHarness({
        instances: [
          runtimeInstance({
            adapter: "microvm",
            sourceKind: "capture",
            runtimeDeadlineAt: deadline,
          }),
        ],
        captureSourced: true,
        daemon: fakeCaptureDaemon(["unreachable"]).layer,
      });
      const { adapter, stop } = stubAdapter({
        id: "microvm",
        inspections: new Map([["container-1", inspection]]),
      });
      yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        captureDrain: { ledger: inMemoryCaptureDrainLedger(), settings },
      }).pipe(Effect.provide(harness.layer), Effect.provide(logger));
      return { lines, stopped: stop.mock.calls.length > 0 };
    });

  it.effect("does not claim the platform ended a VM whose daemon exited while the VM runs on", () =>
    Effect.gen(function* () {
      const { lines, stopped } = yield* reconcileLogging(new Date(Date.now() + 10_000), {
        state: "exited",
        exitCode: 75,
        detail: "sealantd exited 75",
        platformEnded: false,
        platformState: "RUNNING",
      });
      expect(stopped).toBe(false);
      const report = lines.find((line) => line.includes("deadline")) ?? "";
      expect(report).toContain("daemon exited with 75");
      expect(report).toContain("platform still reports the machine RUNNING · disk present");
      expect(report).toMatch(/\d+ s left/);
      expect(report).toContain("Nothing observed says the platform ended it");
      expect(
        lines.some((line) =>
          /ended by the platform|lifetime cap|is lost|not recoverable/.test(line),
        ),
      ).toBe(false);
    }),
  );

  it.effect("does not claim destruction when the runtime does not say what the platform did", () =>
    Effect.gen(function* () {
      const { lines } = yield* reconcileLogging(new Date(Date.now() + 10_000), {
        state: "exited",
        exitCode: 75,
      });
      expect(lines.some((line) => line.includes("platform state not observed"))).toBe(true);
      expect(lines.some((line) => /ended by the platform|lifetime cap|is lost/.test(line))).toBe(
        false,
      );
    }),
  );

  it.effect(
    "reports the platform ending the VM at its cap only on the platform's word, past the deadline",
    () =>
      Effect.gen(function* () {
        const { lines } = yield* reconcileLogging(new Date(Date.now() - 5_000), {
          state: "exited",
          detail: "TERMINATED: maximum duration reached",
          platformEnded: true,
          platformState: "TERMINATED",
        });
        const report = lines.find((line) => line.includes("ended by the platform")) ?? "";
        expect(report).toContain("platform TERMINATED");
        expect(report).toContain("at or past its lifetime cap");
        expect(report).toMatch(/passed \d+ s ago/);
      }),
  );
});

describe("reconcileRuntimeExitsEffect · retention is recorded with the exit (review 4 #5)", () => {
  const settings = {
    pollIntervalMs: 1,
    stallWindowMs: 30,
    unreachableWindowMs: 30,
    requestTimeoutMs: 1_000,
  };

  it.effect(
    "leaves an exited executor `ready` when its retention cannot be recorded, so the next sweep records both",
    () =>
      Effect.gen(function* () {
        // Review 4 #5: the retention write failed and the reconciler committed `failed` anyway; every
        // later sweep keys on `ready`, `launch-retained` or a retention, so the disk dropped out of
        // recovery for good. The exit is not recorded unless its retention is.
        const harness = makeHarness({
          instances: [runtimeInstance()],
          captureSourced: true,
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([["container-1", { state: "exited", exitCode: 75 }]]),
        });
        const { ledger, markRetained } = failingRetention();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(markRetained).toHaveBeenCalledTimes(1);
        expect(recorded).toBe(0);
        expect(harness.markExited).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "does not record a planned stop's exit as stopped when its retention cannot be recorded",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          instances: [runtimeInstance({ stopReason: "user" })],
          captureSourced: true,
          daemon: fakeCaptureDaemon(["unreachable"]).layer,
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map([["container-1", { state: "exited", exitCode: 75 }]]),
        });
        const { ledger } = failingRetention();

        const recorded = yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(recorded).toBe(0);
        expect(harness.markStopped).not.toHaveBeenCalled();
        expect(stop).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "records every ended capture executor nothing settled: retained when its disk remains or it runs, gone when nothing is left",
    () =>
      Effect.gen(function* () {
        // Whatever brought a row to `failed`/`stopped` without a retention (a retention write that
        // failed before this fix, a row from before retention existed), the sweep looks again.
        const harness = makeHarness({
          instances: [],
          // Rows from before the source kind was recorded: their snapshots name a capture source.
          captureSourced: true,
          unsettled: [
            runtimeInstance({ runId: "run_exited", resourceId: "c-exited", status: "failed" }),
            runtimeInstance({ runId: "run_running", resourceId: "c-running", status: "stopped" }),
            runtimeInstance({ runId: "run_gone", resourceId: "c-gone", status: "failed" }),
          ],
        });
        const { adapter, stop } = stubAdapter({
          inspections: new Map<string, RuntimeAdapterInspectResult>([
            ["c-exited", { state: "exited", exitCode: 75 }],
            ["c-running", { state: "running" }],
            ["c-gone", { state: "missing" }],
          ]),
        });
        const ledger = inMemoryCaptureDrainLedger();
        // The running one carries an old attestation: recorded evidence never lets a RUNNING
        // executor go; only a drain can.
        ledger.store.rows.set("run_running", {
          entry: {
            lastProgressAt: undefined,
            last: undefined,
            unreachableSince: undefined,
            keptLogged: false,
            silentLogged: false,
            completionAttested: {
              executorId: "c-running",
              epoch: 1,
              captureN: 4,
              atMs: 0,
              by: "user_1",
            },
          },
          observation: undefined,
          owner: undefined,
          expiresAt: undefined,
        });

        yield* reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          launchMaterialStager: fakeStager().stager,
          captureDrain: { ledger, settings },
        }).pipe(Effect.provide(harness.layer));

        expect(ledger.store.rows.get("run_exited")?.entry.retained).toBeDefined();
        expect(ledger.store.rows.get("run_running")?.entry.retained).toBeDefined();
        expect(ledger.store.rows.get("run_gone")?.observation?.state).toBe("gone");
        expect(stop).not.toHaveBeenCalled();
      }),
  );

  it.effect("leaves an ended executor whose snapshot names no capture source alone", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [],
        unsettled: [runtimeInstance({ runId: "run_git", resourceId: "c-git", status: "failed" })],
      });
      const { adapter, inspect } = stubAdapter({
        inspections: new Map<string, RuntimeAdapterInspectResult>([
          ["c-git", { state: "exited", exitCode: 0 }],
        ]),
      });
      const ledger = inMemoryCaptureDrainLedger();

      yield* reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: fakeStager().stager,
        captureDrain: { ledger, settings },
      }).pipe(Effect.provide(harness.layer));

      expect(inspect).not.toHaveBeenCalled();
      expect(ledger.store.rows.get("run_git")).toBeUndefined();
    }),
  );
});

/** A daemon nothing answers for: the probe finds it unreachable, as an ended one is. */
const silent = () => ({
  boatConnectMaterial: () =>
    Effect.fail(new ConnectMaterialError({ message: "no daemon answers on this VM" })),
});

describe("watchRuntimeExitsEffect", () => {
  it.effect(
    "reconciles the resource an exit event names after the grace window, on the caller's services, and closes every watch with its scope",
    () =>
      Effect.gen(function* () {
        const harness = makeHarness({
          instances: [
            // Git-sourced: this reconciler has no capture drain (a capture source is left alone).
            runtimeInstance({ runId: "run_1", resourceId: "container-1", sourceKind: "git" }),
            runtimeInstance({ runId: "run_2", resourceId: "container-2", sourceKind: "git" }),
          ],
        });
        let handlers: RuntimeAdapterExitWatchInput | undefined;
        const { adapter, inspect, close } = stubAdapter({
          inspections: new Map([
            ["container-1", { state: "exited", exitCode: 137, detail: "killed" }],
            ["container-2", { state: "exited", exitCode: 137, detail: "killed" }],
          ]),
          watch: (h) => {
            handlers = h;
          },
        });
        const noInspect = stubAdapter({ id: "cloudflare" });
        const settle = Effect.promise(() => new Promise<void>((resolve) => setImmediate(resolve)));

        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* watchRuntimeExitsEffect({
              runtimeAdapters: [adapter, noInspect.adapter],
              launchMaterialStager: fakeStager().stager,
              exitGraceMs: 2_000,
            });

            expect(handlers).toBeDefined();
            // The worker's watch is process-wide: no id list, the sweep filters to rows it owns.
            expect(handlers?.resourceIds).toBeUndefined();
            handlers?.onExit({
              resourceId: "container-1",
              result: { state: "exited", exitCode: 137 },
            });
            yield* settle;
            expect(inspect).not.toHaveBeenCalled();
            yield* TestClock.adjust("1999 millis");
            yield* settle;
            expect(inspect).not.toHaveBeenCalled();
            yield* TestClock.adjust("1 millis");
            for (let i = 0; i < 20 && harness.markExited.mock.calls.length === 0; i++)
              yield* settle;
            expect(inspect).toHaveBeenCalledTimes(1);
            expect(inspect).toHaveBeenCalledWith({ resourceId: "container-1" });
            expect(harness.markExited.mock.calls.map(([input]) => input.runId)).toEqual(["run_1"]);
            expect(close).not.toHaveBeenCalled();
          }),
        ).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
        // The scope closed: every subscription with it.
        expect(close).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect("interrupts a check still in its grace window when the scope closes", () =>
    Effect.gen(function* () {
      const harness = makeHarness({
        instances: [runtimeInstance({ resourceId: "container-1", sourceKind: "git" })],
      });
      let handlers: RuntimeAdapterExitWatchInput | undefined;
      const { adapter, inspect } = stubAdapter({
        inspections: new Map([["container-1", { state: "exited", exitCode: 137 }]]),
        watch: (h) => {
          handlers = h;
        },
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* watchRuntimeExitsEffect({
            runtimeAdapters: [adapter],
            launchMaterialStager: fakeStager().stager,
          });
          handlers?.onExit({
            resourceId: "container-1",
            result: { state: "exited", exitCode: 137 },
          });
        }),
      ).pipe(Effect.provide(Layer.merge(harness.layer, TestClock.layer())));
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
      expect(inspect).not.toHaveBeenCalled();
    }),
  );
});

describe("the exit reconciler on Boat", () => {
  // A Boat executor is the reconciler's like any other runtime's: the guard that kept it to
  // Boat's own close is gone. What differs is what the adapter declares (`reportsMissingAsLost`)
  // and a removal it marks `removalPending`; each is run beside a runtime that does not.
  describe("a runtime with no close of its own any more (Boat on the shared path)", () => {
    const boatRow = (overrides: Partial<WorkspaceRuntimeInstance> = {}) =>
      runtimeInstance({
        adapter: "boat",
        resourceId: "bx_23456789",
        reference: "boat:bx_23456789",
        endpoint: "wss://fixture-8080.on.boat.dev/sealant/control",
        sourceKind: "capture",
        ...overrides,
      });
    const settings = {
      pollIntervalMs: 1,
      stallWindowMs: 1_000,
      unreachableWindowMs: 1_000,
      requestTimeoutMs: 1_000,
    };
    /** The sweep with its (expected) warnings and errors kept out of the test output. */
    const sweep = (
      harness: Harness,
      adapter: RuntimeAdapter,
      ledger: ReturnType<typeof inMemoryCaptureDrainLedger>,
      targetOptions: SealantTargetDerivationOptions = {},
      logger?: Logger.Logger<unknown, void>,
    ) =>
      reconcileRuntimeExitsEffect({
        runtimeAdapters: [adapter],
        launchMaterialStager: fakeStager().stager,
        targetOptions,
        captureDrain: { ledger, settings },
      }).pipe(
        Effect.provide(harness.layer),
        Effect.provide(Logger.layer(logger === undefined ? [] : [logger])),
      );
    const exitedOnLiveMachine: RuntimeAdapterInspectResult = {
      state: "exited",
      exitCode: 75,
      platformEnded: false,
      detail: "sealantd in the Boat VM exited before the workspace stopped (code 75, signal null).",
    };

    it.effect(
      "removes a Boat executor whose daemon exited after a final flush sealant observed complete, under its ticket, as any runtime's",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [boatRow()] });
          const { adapter, stop } = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", exitedOnLiveMachine]]),
          });
          const ledger = inMemoryCaptureDrainLedger();
          yield* ledger.recordStatus("run_1", savedStatus(), Date.now());

          expect(yield* sweep(harness, adapter, ledger, silent())).toBe(1);

          expect(harness.markExited).toHaveBeenCalledWith({
            runId: "run_1",
            resourceId: "bx_23456789",
            errorMessage: expect.stringContaining("exited on its own (exitCode: 75)"),
          });
          expect(stop).toHaveBeenCalledTimes(1);
          expect(harness.markRemoved).toHaveBeenCalledWith({
            runId: "run_1",
            resourceId: "bx_23456789",
          });
          const row = ledger.store.rows.get("run_1");
          expect(row?.deletion?.state).toBe("deleted");
          expect(row?.observation?.state).toBe("stopped");
        }),
    );

    it.effect(
      "keeps a Boat executor whose daemon exited with nothing confirmed saved: recorded failed with its retention, never removed",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [boatRow()] });
          const { adapter, stop } = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", exitedOnLiveMachine]]),
          });
          const ledger = inMemoryCaptureDrainLedger();

          expect(yield* sweep(harness, adapter, ledger, silent())).toBe(1);

          expect(harness.markExited).toHaveBeenCalledTimes(1);
          expect(ledger.store.rows.get("run_1")?.entry.retained).toBeDefined();
          expect(stop).not.toHaveBeenCalled();
          expect(harness.markRemoved).not.toHaveBeenCalled();
        }),
    );

    it.effect(
      "inspects a Boat run whose stop is requested, and records a planned stop that ended it",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [boatRow({ stopReason: "user" })] });
          const { adapter, inspect, stop } = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", exitedOnLiveMachine]]),
          });
          const ledger = inMemoryCaptureDrainLedger();
          yield* ledger.recordStatus("run_1", savedStatus(), Date.now());

          expect(yield* sweep(harness, adapter, ledger, silent())).toBe(1);

          expect(inspect).toHaveBeenCalledTimes(1);
          expect(harness.markExited).not.toHaveBeenCalled();
          expect(harness.markStopped).toHaveBeenCalledWith({ runId: "run_1", stopReason: "user" });
          expect(stop).toHaveBeenCalledTimes(1);
        }),
    );

    it.effect(
      "leaves a missing executor alone while another path's removal of it is live: nothing written, the runtime not asked",
      () =>
        Effect.gen(function* () {
          // The second observer of a stop: the stop's own removal is issued and held, the runtime
          // already answers that the executor is gone, and the stop has not recorded it yet.
          const harness = makeHarness({ instances: [boatRow({ stopReason: "user" })] });
          const { adapter, stop } = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", { state: "missing" }]]),
          });
          const ledger = inMemoryCaptureDrainLedger();
          yield* ledger.recordStatus("run_1", savedStatus(), Date.now());
          const read = yield* ledger.read("run_1");
          const authorized = yield* ledger.authorizeDeletion(
            "run_1",
            read.readable ? (read.entry?.evidenceVersion ?? 0) : -1,
          );
          if (authorized.kind !== "authorized") throw new Error(authorized.kind);
          expect(yield* ledger.issueDeletion("run_1", authorized.ticket)).toBe(true);
          const levels: string[] = [];
          const recorder = Logger.make(({ logLevel }) => {
            levels.push(logLevel);
          });

          expect(yield* sweep(harness, adapter, ledger, silent(), recorder)).toBe(0);

          expect(stop).not.toHaveBeenCalled();
          expect(harness.markStopped).not.toHaveBeenCalled();
          expect(harness.markExited).not.toHaveBeenCalled();
          expect(harness.markRemoved).not.toHaveBeenCalled();
          expect(levels).not.toContain("Error");
          // The stop's removal is untouched: still issued, still its issuer's.
          const row = ledger.store.rows.get("run_1");
          expect(row?.deletion).toMatchObject({
            state: "deleting-issued",
            token: authorized.ticket.token,
          });
          expect(row?.observation).toBeUndefined();
        }),
    );

    it.effect.each([
      ["lost, for a runtime that declares it", true, "gone"],
      ["stopped, as always, for one that does not", false, "stopped"],
    ] as const)(
      "reports a ready executor the runtime no longer has, with nothing on record that its work was saved, as %s",
      ([_name, declares, state]) =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [boatRow()] });
          const stub = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", { state: "missing" }]]),
          });
          const adapter: RuntimeAdapter = declares
            ? { ...stub.adapter, reportsMissingAsLost: true }
            : stub.adapter;
          const ledger = inMemoryCaptureDrainLedger();

          expect(yield* sweep(harness, adapter, ledger, silent())).toBe(1);

          // Recorded as every runtime's lost executor is, and the runtime asked to clean up.
          expect(harness.markExited).toHaveBeenCalledWith({
            runId: "run_1",
            resourceId: "bx_23456789",
            errorMessage: expect.stringContaining("is gone"),
          });
          expect(stub.stop).toHaveBeenCalledTimes(1);
          expect(harness.markRemoved).toHaveBeenCalledTimes(1);
          expect(ledger.store.rows.get("run_1")?.observation?.state).toBe(state);
        }),
    );

    it.effect(
      "reports a missing executor whose final flush was observed complete as stopped, declared or not",
      () =>
        Effect.gen(function* () {
          for (const declares of [true, false]) {
            const harness = makeHarness({ instances: [boatRow()] });
            const stub = stubAdapter({
              id: "boat",
              inspections: new Map([["bx_23456789", { state: "missing" }]]),
            });
            const adapter: RuntimeAdapter = declares
              ? { ...stub.adapter, reportsMissingAsLost: true }
              : stub.adapter;
            const ledger = inMemoryCaptureDrainLedger();
            yield* ledger.recordStatus("run_1", savedStatus(), Date.now());

            expect(yield* sweep(harness, adapter, ledger, silent())).toBe(1);
            expect(ledger.store.rows.get("run_1")?.observation?.state).toBe("stopped");
          }
        }),
    );

    it.effect(
      "says nothing failed when the runtime accepted the removal of an ended executor and has not finished it: it stays issued and nothing is recorded removed",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({ instances: [boatRow()] });
          const stub = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", exitedOnLiveMachine]]),
          });
          const stop = vi.fn(async (): Promise<never> => {
            throw removalPending(new Error("the provider is still deleting it"));
          });
          const adapter: RuntimeAdapter = { ...stub.adapter, stop: effectCalls({ stop }).stop };
          const ledger = inMemoryCaptureDrainLedger();
          yield* ledger.recordStatus("run_1", savedStatus(), Date.now());
          const levels: string[] = [];
          const recorder = Logger.make(({ logLevel }) => {
            levels.push(logLevel);
          });

          expect(yield* sweep(harness, adapter, ledger, silent(), recorder)).toBe(1);

          expect(stop).toHaveBeenCalledTimes(1);
          expect(levels).not.toContain("Error");
          expect(levels).not.toContain("Warn");
          expect(harness.markRemoved).not.toHaveBeenCalled();
          const row = ledger.store.rows.get("run_1");
          expect(row?.deletion?.state).toBe("deleting-issued");
          expect(row?.observation?.state).not.toBe("stopped");
        }),
    );

    it.effect(
      "settles a Boat executor that ended with nothing recorded, as any runtime's: retained when its work is not confirmed saved",
      () =>
        Effect.gen(function* () {
          const harness = makeHarness({
            instances: [],
            unsettled: [boatRow({ runId: "run_failed", status: "failed" })],
          });
          const { adapter, inspect, stop } = stubAdapter({
            id: "boat",
            inspections: new Map([["bx_23456789", exitedOnLiveMachine]]),
          });
          const ledger = inMemoryCaptureDrainLedger();

          expect(yield* sweep(harness, adapter, ledger)).toBe(0);

          expect(inspect).toHaveBeenCalledTimes(1);
          expect(stop).not.toHaveBeenCalled();
          expect(ledger.store.rows.get("run_failed")?.entry.retained).toBeDefined();
        }),
    );
  });
});
