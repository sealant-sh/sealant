/**
 * The retained-launch sweep: a capture-sourced launch that failed after its executor became
 * ready was kept (`LAUNCH_RETAINED_ERROR_CODE`). The reaper drains it through the shared stop
 * path and stops it only once the daemon confirms its final flush complete.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import {
  ConnectedAccountRepo,
  LAUNCH_RETAINED_ERROR_CODE,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type ConnectedAccountRepoService,
  type WorkspaceAttemptRepoService,
  type WorkspaceRepoService,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceRepoService,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { Effect, Layer, Option, Tracer } from "effect";

import { type PromiseStop, effectCalls } from "../runtime/runtime-adapter.fixture.js";
import { removalPending, type RuntimeAdapter } from "../runtime/runtime-adapter.js";
import { captureStatus, fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import { inMemoryCaptureDrainLedger } from "./capture-drain.js";
import { reapExpiredWorkspacesEffect } from "./reap-expired-workspaces.js";

const retainedRow: WorkspaceRuntimeInstance = {
  imageScope: null,
  publication: null,
  publicationId: null,
  runId: "run_retained",
  status: "failed",
  adapter: "docker",
  resourceId: "container-retained",
  reference: "sealant-retained",
  endpoint: null,
  errorCode: LAUNCH_RETAINED_ERROR_CODE,
  errorMessage: "credential file write failed",
  stopReason: null,
  launchCredentialInjections: null,
  launchedAt: null,
  finishedAt: null,
  runtimeDeadlineAt: null,
  launchOwner: null,
  launchLeaseExpiresAt: null,
  hostVmDataDiskPath: null,
  hostVmBaseImageDigest: null,
  captureClaimedAt: null,
  hostVmRunnerEgress: null,
  controlScope: null,
  launchTraceparent: null,
  launchTracestate: null,
  daemonImage: null,
  daemonRecoveryBoot: null,
  removedAt: null,
  sourceKind: "capture",
  createdAt: new Date("2026-09-27T00:00:00.000Z"),
  updatedAt: new Date("2026-09-27T00:00:00.000Z"),
};

const sweep = (
  daemon: ReturnType<typeof fakeCaptureDaemon>,
  row: WorkspaceRuntimeInstance = retainedRow,
  tracer?: Tracer.Tracer,
) =>
  Effect.gen(function* () {
    const markStopped = vi.fn((input: { runId: string; stopReason: string }) =>
      Effect.succeed({
        ...retainedRow,
        status: "stopped" as const,
        stopReason: "failed" as const,
        runId: input.runId,
      }),
    );
    const setWorkspaceStatus = vi.fn(() => Effect.succeed(null));
    const stop = vi.fn(async () => ({
      adapter: "docker" as const,
      resourceId: "container-retained",
      outcome: "stopped" as const,
    }));
    const adapter: RuntimeAdapter = {
      id: "docker",
      supports: () => ({ supported: true }),
      ...effectCalls({
        launch: async () => {
          throw new Error("unused");
        },
        stop,
        inspect: async () => ({ state: "running" }),
      }),
    };
    const serviceLayer = Layer.mergeAll(
      Layer.mergeAll(
        Layer.succeed(
          WorkspaceRuntimeInstanceRepo,
          fakeService<
            WorkspaceRuntimeInstanceRepoService &
              WorkspaceRuntimeLaunchRepoService &
              WorkspaceRuntimeRemainsRepoService
          >({
            listRunningInstances: () => Effect.succeed([]),
            getRuntimeInstanceByRunId: () => Effect.succeed(row),
            markStopped,
            markRemoved: () => Effect.void,
            markStopRequested: () => Effect.void,
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeLaunchRepo,
          fakeService<WorkspaceRuntimeLaunchRepoService>({
            listRetainedLaunches: () => Effect.succeed([row]),
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeRemainsRepo,
          fakeService<WorkspaceRuntimeRemainsRepoService>({}),
        ),
      ),
      Layer.succeed(WorkspaceRepo, fakeService<WorkspaceRepoService>({ setWorkspaceStatus })),
      Layer.succeed(
        WorkspaceAttemptRepo,
        fakeService<WorkspaceAttemptRepoService>({
          getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
        }),
      ),
      Layer.mergeAll(
        Layer.succeed(ConnectedAccountRepo, fakeService<ConnectedAccountRepoService>({})),
        Layer.succeed(ConnectedAccountSyncRepo, fakeService<ConnectedAccountSyncRepoService>({})),
        Layer.succeed(
          ConnectedAccountBindingRepo,
          fakeService<ConnectedAccountBindingRepoService>({}),
        ),
      ),
      daemon.layer,
    );
    const reaped = yield* reapExpiredWorkspacesEffect({
      runtimeAdapters: [adapter],
      captureDrain: {
        ledger: inMemoryCaptureDrainLedger(),
        settings: {
          pollIntervalMs: 1,
          stallWindowMs: 30,
          unreachableWindowMs: 30,
          requestTimeoutMs: 1_000,
        },
      },
    }).pipe(
      Effect.provide(serviceLayer),
      tracer === undefined ? (effect) => effect : Effect.withTracer(tracer),
    );
    return { reaped, stop, markStopped, setWorkspaceStatus };
  });

describe("reapExpiredWorkspaces · retained launches", () => {
  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live("drains a retained launch and stops it once the final flush is complete", () =>
    Effect.gen(function* () {
      const daemon = fakeCaptureDaemon([
        captureStatus({ pending: 1, uploadedBytes: 1 }),
        savedStatus(),
      ]);
      const result = yield* sweep(daemon);

      expect(daemon.flushRequests[0]).toMatchObject({ kind: "final" });
      expect(result.stop).toHaveBeenCalledTimes(1);
      expect(result.markStopped).toHaveBeenCalledWith({
        runId: "run_retained",
        stopReason: "failed",
      });
      // The launch failed: the workspace's stored status (the API's intent anchor) is left alone.
      expect(result.setWorkspaceStatus).not.toHaveBeenCalled();
    }),
  );

  it.effect("stops it in a trace of its own, linked to the launch that started it", () =>
    Effect.gen(function* () {
      const spans: Tracer.NativeSpan[] = [];
      const tracer = Tracer.make({
        span: (options) => {
          const span = new Tracer.NativeSpan(options);
          spans.push(span);
          return span;
        },
      });
      const row = {
        ...retainedRow,
        launchTraceparent: "00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01",
      };
      yield* sweep(fakeCaptureDaemon([savedStatus()]), row, tracer);

      const reap = spans.find((span) => span.name === "sealant.workspace.reap_runtime");
      expect(reap?.attributes.get("sealant.reap.reason")).toBe("retained");
      expect(reap !== undefined && Option.isNone(reap.parent)).toBe(true);
      expect(reap?.links.map((link) => `${link.span.traceId}-${link.span.spanId}`)).toEqual([
        "0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331",
      ]);
    }),
  );

  it.effect("keeps a retained launch whose daemon cannot confirm its work saved", () =>
    Effect.gen(function* () {
      const result = yield* sweep(fakeCaptureDaemon([captureStatus({ pending: 0 })]));
      expect(result.stop).not.toHaveBeenCalled();
      expect(result.markStopped).not.toHaveBeenCalled();
    }),
  );
});

// The reaper is sequential and serves every runtime: a removal its runtime accepted and has not
// finished (a Boat deletion stuck in `processing`) must neither fail the sweep nor keep the
// executors after it waiting.
describe("reapExpiredWorkspaces · a removal the runtime has not finished", () => {
  it.effect(
    "defers that executor without an error and goes on to the next one in the same tick",
    () =>
      Effect.gen(function* () {
        const rows = [
          { ...retainedRow, runId: "run_stuck", resourceId: "container-stuck" },
          { ...retainedRow, runId: "run_next", resourceId: "container-next" },
        ];
        const markStopped = vi.fn((input: { runId: string; stopReason: string }) =>
          Effect.succeed({ ...retainedRow, status: "stopped" as const, runId: input.runId }),
        );
        const stop = vi.fn<PromiseStop>(async (input) => {
          if (input.resourceId === "container-stuck")
            throw removalPending(new Error("the provider is still deleting it"));
          return { adapter: "docker", resourceId: input.resourceId, outcome: "stopped" };
        });
        const adapter: RuntimeAdapter = {
          id: "docker",
          supports: () => ({ supported: true }),
          ...effectCalls({
            launch: async () => {
              throw new Error("unused");
            },
            stop,
            inspect: async () => ({ state: "running" }),
          }),
        };
        const ledger = inMemoryCaptureDrainLedger();
        const serviceLayer = Layer.mergeAll(
          Layer.mergeAll(
            Layer.succeed(
              WorkspaceRuntimeInstanceRepo,
              fakeService<
                WorkspaceRuntimeInstanceRepoService &
                  WorkspaceRuntimeLaunchRepoService &
                  WorkspaceRuntimeRemainsRepoService
              >({
                listRunningInstances: () => Effect.succeed([]),
                getRuntimeInstanceByRunId: (runId: string) =>
                  Effect.succeed(rows.find((row) => row.runId === runId)),
                markStopped,
                markRemoved: () => Effect.void,
                markStopRequested: () => Effect.void,
              }),
            ),
            Layer.succeed(
              WorkspaceRuntimeLaunchRepo,
              fakeService<WorkspaceRuntimeLaunchRepoService>({
                listRetainedLaunches: () => Effect.succeed(rows),
              }),
            ),
            Layer.succeed(
              WorkspaceRuntimeRemainsRepo,
              fakeService<WorkspaceRuntimeRemainsRepoService>({}),
            ),
          ),
          Layer.succeed(
            WorkspaceRepo,
            fakeService<WorkspaceRepoService>({
              setWorkspaceStatus: () => Effect.succeed(null),
            }),
          ),
          Layer.succeed(
            WorkspaceAttemptRepo,
            fakeService<WorkspaceAttemptRepoService>({
              getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
            }),
          ),
          Layer.mergeAll(
            Layer.succeed(ConnectedAccountRepo, fakeService<ConnectedAccountRepoService>({})),
            Layer.succeed(
              ConnectedAccountSyncRepo,
              fakeService<ConnectedAccountSyncRepoService>({}),
            ),
            Layer.succeed(
              ConnectedAccountBindingRepo,
              fakeService<ConnectedAccountBindingRepoService>({}),
            ),
          ),
          fakeCaptureDaemon([savedStatus()]).layer,
        );
        const reaped = yield* reapExpiredWorkspacesEffect({
          runtimeAdapters: [adapter],
          captureDrain: {
            ledger,
            settings: {
              pollIntervalMs: 1,
              stallWindowMs: 30,
              unreachableWindowMs: 30,
              requestTimeoutMs: 1_000,
            },
          },
        }).pipe(Effect.provide(serviceLayer));
        // Both were worked on: one deferred, one stopped.
        expect(reaped).toBe(2);
        expect(stop.mock.calls.map(([input]) => input.resourceId)).toEqual([
          "container-stuck",
          "container-next",
        ]);
        expect(markStopped.mock.calls.map(([input]) => input.runId)).toEqual(["run_next"]);
        expect(ledger.store.rows.get("run_stuck")?.deletion?.state).toBe("deleting-issued");
        expect(ledger.store.rows.get("run_stuck")?.observation?.state).toBe("stop-failed");
        expect(ledger.store.rows.get("run_next")?.observation?.state).toBe("stopped");
      }),
  );
});
