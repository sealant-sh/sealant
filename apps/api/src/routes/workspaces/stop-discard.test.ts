/**
 * `stop({ discardUnsaved: true })`: the owner's explicit, audited way to end a workspace whose
 * unsaved captures a drain would otherwise keep forever. The request is recorded (who, when)
 * before the stop is enqueued, and it is accepted on a workspace whose stop was already recorded
 * (the kept one). A plain stop of such a workspace stays a no-op.
 */
import { describe, expect, it } from "@effect/vitest";
import type { CaptureExecutorOrigin } from "@sealant/api-contracts";
import {
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  type Workspace,
  type WorkspaceAttemptRepoService,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobRepoService,
  type WorkspaceCaptureDrainRepoService,
  type WorkspaceRepoService,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  WorkspaceCaptureObservationRepo,
  type WorkspaceCaptureObservationRepoService,
  WorkspaceCaptureDeletionRepo,
  type WorkspaceCaptureDeletionRepoService,
  WorkspaceCaptureRecoveryRepo,
  type WorkspaceCaptureRecoveryRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  attemptRow,
  buildJobRow,
  captureDrainRow,
  runtimeInstanceRow,
  workspaceRow,
} from "@sealant/db/testing/rows";
import { DaemonConnections } from "@sealant/workspaces";
import { Effect, Layer, Logger } from "effect";

import { WorkspaceLifecyclePublisherService } from "../../services/control-plane-capabilities/service.js";
import { mapWorkspaceCaptureDrain, recoverWorkspace, stopWorkspace } from "./workspaces.module.js";

const now = new Date("2026-09-27T12:00:00.000Z");

const harness = (
  status: Workspace["status"],
  options: {
    readonly observedEpoch?: number;
    /** More of sealant's last observation than its epoch (`last_status`), and when it was read. */
    readonly observedStatus?: Record<string, unknown>;
    readonly observedAt?: Date;
    readonly retained?: boolean;
    /** The launch identity the create named (recorded on the attempt). */
    readonly launchId?: string;
    /** No runtime yet: the launch's build job is in this state. */
    readonly launching?: WorkspaceBuildJob["status"];
    /** The launch's build job's error code, when it failed. */
    readonly launchErrorCode?: string;
    /** More of the executor's runtime row (its endpoint, its recorded control scope). */
    readonly runtime?: Partial<Parameters<typeof runtimeInstanceRow>[0]>;
  } = {},
) => {
  const cancelledJobs: string[] = [];
  const cancelledAttempts: Array<{ id: string; cancelReason: string }> = [];
  const discards: Array<{ runId: string; requestedBy: string }> = [];
  const attestations: Array<{
    runId: string;
    executorId: string;
    epoch: number;
    launchId?: string;
  }> = [];
  const recoveries: string[] = [];
  const stops: string[] = [];
  const statuses: string[] = [];
  const workspace = workspaceRow({
    id: "ws_1",
    ownerUserId: "user_owner",
    status,
    latestRunId: "run_1",
  });
  const serviceLayer = Layer.mergeAll(
    Layer.succeed(
      WorkspaceAttemptRepo,
      fakeService<WorkspaceAttemptRepoService>({
        getAttemptById: (id: string) =>
          Effect.succeed(attemptRow({ id, launchId: options.launchId ?? null })),
        markAttemptCancelled: (input: { id: string; cancelReason: string }) => {
          cancelledAttempts.push(input);
          return Effect.succeed(null);
        },
      }),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceBuildJobRepo,
        fakeService<WorkspaceBuildJobRepoService>({
          getLatestJobByRunId: () =>
            Effect.succeed(
              options.launching === undefined
                ? undefined
                : buildJobRow({
                    id: "job_1",
                    status: options.launching,
                    errorCode: options.launchErrorCode ?? null,
                  }),
            ),
        }),
      ),
      Layer.succeed(
        WorkspaceBuildJobStateRepo,
        fakeService<WorkspaceBuildJobStateRepoService>({
          cancelUnbuiltJob: (input: { id: string }) => {
            cancelledJobs.push(input.id);
            return Effect.succeed(buildJobRow({ id: input.id, status: "failed" }));
          },
        }),
      ),
    ),
    Layer.succeed(
      WorkspaceRepo,
      fakeService<WorkspaceRepoService>({
        getWorkspaceById: () => Effect.succeed(workspace),
        setWorkspaceStatus: (input: { status: string }) => {
          statuses.push(input.status);
          return Effect.succeed(workspace);
        },
      }),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: () =>
            Effect.succeed(
              options.launching !== undefined
                ? undefined
                : runtimeInstanceRow({
                    runId: "run_1",
                    status: "ready",
                    adapter: "docker",
                    resourceId: "container-1",
                    reference: "sealant-run-1",
                    ...options.runtime,
                  }),
            ),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceCaptureDrainRepo,
        fakeService<WorkspaceCaptureDrainRepoService>({
          requestDiscard: (input: { runId: string; requestedBy: string }) => {
            discards.push(input);
            return Effect.succeed(captureDrainRow({}));
          },
          getByRunId: () =>
            Effect.succeed(
              options.observedEpoch === undefined
                ? undefined
                : captureDrainRow({
                    runId: "run_1",
                    lastStatus: { epoch: options.observedEpoch, ...options.observedStatus },
                    lastStatusAt: options.observedAt ?? null,
                  }),
            ),
          attestCompletion: (input: { runId: string; executorId: string; epoch: number }) => {
            attestations.push(input);
            return Effect.succeed(captureDrainRow({}));
          },
        }),
      ),
      Layer.succeed(
        WorkspaceCaptureObservationRepo,
        fakeService<WorkspaceCaptureObservationRepoService>({}),
      ),
      Layer.succeed(
        WorkspaceCaptureDeletionRepo,
        fakeService<WorkspaceCaptureDeletionRepoService>({}),
      ),
      Layer.succeed(
        WorkspaceCaptureRecoveryRepo,
        fakeService<WorkspaceCaptureRecoveryRepoService>({
          requestRecovery: (runId: string) => {
            recoveries.push(runId);
            return Effect.succeed(
              options.retained === true ? captureDrainRow({ runId }) : undefined,
            );
          },
        }),
      ),
    ),
    Layer.succeed(WorkspaceLifecyclePublisherService, {
      publishStopRequested: ({ runId }) => {
        stops.push(runId);
        return Promise.resolve();
      },
    }),
    // A stop asks nothing of the daemon; it only lets its pooled connections go.
    Layer.mock(DaemonConnections, { evict: () => Effect.void }),
  );
  const stop = (
    payload: {
      ownerUserId: string;
      discardUnsaved?: boolean;
      completion?: {
        captureN: number;
        epoch: number;
        executorId: string;
        launchId?: string;
        sealedAt?: string;
        origin?: CaptureExecutorOrigin;
      };
    },
    logger: Layer.Layer<never> = Layer.empty,
  ) =>
    stopWorkspace({ workspaceId: "ws_1", payload }).pipe(
      Effect.provide(serviceLayer),
      Effect.provide(logger),
    );
  const recover = () =>
    recoverWorkspace({ workspaceId: "ws_1", payload: { ownerUserId: "user_owner" } }).pipe(
      Effect.provide(serviceLayer),
    );
  return {
    stop,
    recover,
    discards,
    attestations,
    recoveries,
    stops,
    statuses,
    cancelledJobs,
    cancelledAttempts,
  };
};

describe("stopWorkspace · before the image is built", () => {
  it.effect(
    "cancels a launch still building its image: nothing launches, and the run ends cancelled",
    () =>
      Effect.gen(function* () {
        for (const launching of ["queued", "running"] as const) {
          const h = harness("running", { launching });
          expect(yield* h.stop({ ownerUserId: "user_owner" })).toEqual({
            workspaceId: "ws_1",
            status: "cancelled",
          });
          expect(h.cancelledJobs).toEqual(["job_1"]);
          expect(h.cancelledAttempts).toEqual([
            { id: "run_1", cancelReason: "stopped before its image was built" },
          ]);
          // There is no runtime to tear down: no stop is enqueued.
          expect(h.stops).toEqual([]);
        }
      }),
  );

  it.effect(
    "answers a stop after the build failed: nothing launched and nothing will, so there is nothing to refuse",
    () =>
      Effect.gen(function* () {
        for (const [errorCode, status] of [
          ["image-build-stalled", "failed"],
          ["launch-stopped", "cancelled"],
        ] as const) {
          const h = harness("failed", { launching: "failed", launchErrorCode: errorCode });
          expect(yield* h.stop({ ownerUserId: "user_owner" })).toEqual({
            workspaceId: "ws_1",
            status,
          });
          expect(h.cancelledJobs).toEqual([]);
          expect(h.cancelledAttempts).toEqual([]);
          expect(h.stops).toEqual([]);
        }
      }),
  );

  it.effect("still refuses between the build and the runtime's first record", () =>
    Effect.gen(function* () {
      const h = harness("running", { launching: "succeeded" });
      expect(yield* Effect.flip(h.stop({ ownerUserId: "user_owner" }))).toMatchObject({
        message: expect.stringContaining("still launching"),
      });
      expect(h.cancelledJobs).toEqual([]);
    }),
  );
});

describe("stopWorkspace · discardUnsaved", () => {
  it.effect("records who discarded the unsaved captures, then enqueues the stop", () =>
    Effect.gen(function* () {
      const h = harness("ready");
      yield* h.stop({ ownerUserId: "user_owner", discardUnsaved: true });
      expect(h.discards).toEqual([{ runId: "run_1", requestedBy: "user_owner" }]);
      expect(h.stops).toEqual(["run_1"]);
    }),
  );

  it.effect("ends a workspace whose stop was already recorded and a drain kept running", () =>
    Effect.gen(function* () {
      const h = harness("stopped");
      yield* h.stop({ ownerUserId: "user_owner" });
      expect(h.stops).toEqual([]);
      yield* h.stop({ ownerUserId: "user_owner", discardUnsaved: true });
      expect(h.discards).toHaveLength(1);
      expect(h.stops).toEqual(["run_1"]);
    }),
  );

  it.effect("logs the discard as requested, never as a termination that has not happened", () =>
    Effect.gen(function* () {
      // Review 2 #15: the API logged "the runtime is terminated without a drain" before it even
      // recorded the stop intent or enqueued it; a queue failure left the runtime alive.
      const h = harness("ready");
      const lines: string[] = [];
      const recorder = Logger.make(({ message }) => {
        lines.push(Array.isArray(message) ? message.join(" ") : String(message));
      });
      yield* h.stop({ ownerUserId: "user_owner", discardUnsaved: true }, Logger.layer([recorder]));
      expect(lines.some((line) => line.includes("discard requested"))).toBe(true);
      expect(lines.some((line) => /terminated/.test(line))).toBe(false);
    }),
  );

  it.effect("refuses anyone but the owner", () =>
    Effect.gen(function* () {
      const h = harness("stopped");
      expect(
        yield* Effect.flip(h.stop({ ownerUserId: "someone_else", discardUnsaved: true })),
      ).toMatchObject({ message: expect.stringMatching(/not found/) });
      expect(h.discards).toEqual([]);
    }),
  );

  it("reports the audit on the workspace's captureDrain", () => {
    expect(
      mapWorkspaceCaptureDrain(
        captureDrainRow({
          runId: "run_1",
          state: "discarded",
          detail: "unsaved captures discarded",
          observedAt: now,
          preservationStartsAt: null,
          discardRequestedAt: now,
          discardRequestedBy: "user_owner",
        }),
      ),
    ).toEqual({
      state: "discarded",
      detail: "unsaved captures discarded",
      observedAt: now.toISOString(),
      discard: { requestedBy: "user_owner", requestedAt: now.toISOString() },
    });
  });
});

/** A position in the executor's own history (sealantd's stamp). */
const position = (observation: number) => ({
  epoch: 3,
  launch: "launch-1",
  bootId: "boot-1",
  bootGeneration: 1,
  observation,
  headN: 41,
});

describe("stopWorkspace · completion attestation", () => {
  it.effect("records an attestation that names the current executor, and enqueues the stop", () =>
    Effect.gen(function* () {
      // sealant last read the daemon mid-flush, before the seal by the executor's own order.
      const h = harness("ready", {
        observedEpoch: 3,
        observedStatus: {
          headN: 41,
          pending: 2,
          complete: false,
          incompleteReason: "in-progress",
          origin: position(40),
        },
        observedAt: new Date(now.getTime() - 10 * 60_000),
      });
      const response = yield* h.stop({
        ownerUserId: "user_owner",
        completion: {
          captureN: 41,
          epoch: 3,
          executorId: "container-1",
          sealedAt: now.toISOString(),
          origin: position(41),
        },
      });
      expect(response.completion).toEqual({ outcome: "accepted" });
      expect(h.attestations).toEqual([
        expect.objectContaining({
          runId: "run_1",
          executorId: "container-1",
          epoch: 3,
          captureN: 41,
        }),
      ]);
      expect(h.stops).toEqual(["run_1"]);
    }),
  );

  // Review 6 #6: clocks order nothing. The same mid-flush observation, ten minutes before the
  // seal's time, cannot be placed before a seal that carries no position.
  it.effect(
    "ignores an attestation whose seal no position orders after an observation of its capture",
    () =>
      Effect.gen(function* () {
        const h = harness("ready", {
          observedEpoch: 3,
          observedStatus: {
            headN: 41,
            pending: 2,
            complete: false,
            incompleteReason: "in-progress",
          },
          observedAt: new Date(now.getTime() - 10 * 60_000),
        });
        const response = yield* h.stop({
          ownerUserId: "user_owner",
          completion: {
            captureN: 41,
            epoch: 3,
            executorId: "container-1",
            sealedAt: now.toISOString(),
          },
        });
        expect(response.completion).toMatchObject({ outcome: "ignored" });
        expect(h.attestations).toEqual([]);
      }),
  );

  it.effect(
    "ignores an attestation about another executor or an older epoch, and still stops",
    () =>
      Effect.gen(function* () {
        const other = harness("ready");
        const response = yield* other.stop({
          ownerUserId: "user_owner",
          completion: { captureN: 41, epoch: 3, executorId: "container-OTHER" },
        });
        expect(response.completion).toMatchObject({
          outcome: "ignored",
          detail: expect.stringContaining("container-OTHER"),
        });
        expect(other.attestations).toEqual([]);
        expect(other.stops).toEqual(["run_1"]);

        const stale = harness("ready", { observedEpoch: 4 });
        expect(
          (yield* stale.stop({
            ownerUserId: "user_owner",
            completion: { captureN: 41, epoch: 3, executorId: "run_1" },
          })).completion,
        ).toMatchObject({ outcome: "ignored", detail: expect.stringContaining("older") });
        expect(stale.attestations).toEqual([]);
      }),
  );

  it.effect("ignores a seal that sealant's own later observation contradicts (review 4 #1)", () =>
    Effect.gen(function* () {
      // Capture 41 was sealed; then the disk changed and the FINAL could not snapshot it. sealant
      // read that failed answer after the seal: the older seal does not override it.
      const failed = {
        headN: 41,
        complete: false,
        incompleteReason: "snapshot-failed",
        unreadable: 1,
      };
      const sealedAt = new Date(now.getTime() - 10 * 60_000).toISOString();
      for (const [observedStatus, completion] of [
        // Read after the seal.
        [failed, { captureN: 41, epoch: 3, executorId: "container-1", sealedAt }],
        // No seal time: nothing shows the seal came after the failed answer.
        [failed, { captureN: 41, epoch: 3, executorId: "container-1" }],
        // A capture past the sealed one exists.
        [
          { ...failed, headN: 42 },
          { captureN: 41, epoch: 3, executorId: "container-1", sealedAt },
        ],
      ] as const) {
        const h = harness("ready", { observedEpoch: 3, observedStatus, observedAt: now });
        const answer = yield* h.stop({ ownerUserId: "user_owner", completion });
        expect(answer.completion).toMatchObject({ outcome: "ignored" });
        expect(h.attestations).toEqual([]);
      }
    }),
  );

  it.effect(
    "records the seal's time with an accepted attestation, and refuses one that is not a time",
    () =>
      Effect.gen(function* () {
        const h = harness("ready");
        yield* h.stop({
          ownerUserId: "user_owner",
          completion: {
            captureN: 41,
            epoch: 3,
            executorId: "container-1",
            sealedAt: "2026-09-27T11:59:00.000Z",
          },
        });
        expect(h.attestations).toEqual([
          expect.objectContaining({ sealedAt: new Date("2026-09-27T11:59:00.000Z") }),
        ]);
        const bad = harness("ready");
        expect(
          (yield* bad.stop({
            ownerUserId: "user_owner",
            completion: { captureN: 41, epoch: 3, executorId: "container-1", sealedAt: "soon" },
          })).completion,
        ).toMatchObject({ outcome: "ignored" });
        expect(bad.attestations).toEqual([]);
      }),
  );

  it.effect("accepts an attestation for a workspace already stopped whose executor was kept", () =>
    Effect.gen(function* () {
      const h = harness("stopped");
      yield* h.stop({
        ownerUserId: "user_owner",
        completion: { captureN: 7, epoch: 1, executorId: "sealant-run-1" },
      });
      expect(h.attestations).toHaveLength(1);
      expect(h.stops).toEqual(["run_1"]);
    }),
  );
});

describe("recoverWorkspace", () => {
  it.effect(
    "makes a retained executor's recovery due now and says whether its runtime can restart it",
    () =>
      Effect.gen(function* () {
        const h = harness("stopped", { retained: true });
        expect(yield* h.recover()).toEqual({
          workspaceId: "ws_1",
          state: "requested",
          recoverable: true,
        });
        expect(h.recoveries).toEqual(["run_1"]);
      }),
  );

  it.effect("names the scope a retained host VM launched before scopes were recorded mounts", () =>
    Effect.gen(function* () {
      // Recorded by a release before `control_scope`: only its endpoint names the directory.
      const h = harness("stopped", {
        retained: true,
        runtime: {
          adapter: "host-vm",
          resourceId: "sealant-vm-run-1",
          reference: "sealant-vm-run-1",
          endpoint: "unix:///var/lib/mend/control/sealant-vm-run-1/control.sock",
          controlScope: null,
        },
      });
      expect(yield* h.recover()).toMatchObject({
        state: "requested",
        controlScope: "sealant-vm-run-1",
      });
    }),
  );

  it.effect("does nothing for a workspace with no retained executor", () =>
    Effect.gen(function* () {
      const h = harness("stopped");
      expect(yield* h.recover()).toEqual({ workspaceId: "ws_1", state: "not-retained" });
    }),
  );

  it("reports retention and an accepted attestation on the workspace's captureDrain", () => {
    expect(
      mapWorkspaceCaptureDrain(
        captureDrainRow({
          runId: "run_1",
          state: "kept",
          detail: "not saved · retained · executor exited",
          observedAt: now,
          preservationStartsAt: null,
          discardRequestedAt: null,
          discardRequestedBy: null,
          retainedAt: now,
          retainedReason: "executor exited",
          recoveryAttempts: 2,
          nextRecoveryAt: now,
          lastRecoveryError: "docker start failed",
          completionExecutorId: "container-1",
          completionEpoch: 3,
          completionCaptureN: 41,
          completionAttestedAt: now,
        }),
        { runId: "run_1", adapter: "k8s", resourceId: "ws-run-1", reference: "ws-run-1" },
      ),
    ).toMatchObject({
      executor: { runId: "run_1", adapter: "k8s", resourceId: "ws-run-1", reference: "ws-run-1" },
      retained: {
        since: now.toISOString(),
        reason: "executor exited",
        recoverable: false,
        recoveryAttempts: 2,
        nextRecoveryAt: now.toISOString(),
        lastRecoveryError: "docker start failed",
      },
      completion: { executorId: "container-1", epoch: 3, captureN: 41 },
    });
  });
});

describe("stopWorkspace · completion names the launch (decision 5, review 3)", () => {
  const completion = { captureN: 41, epoch: 3, executorId: "container-1" };

  it.effect("records an attestation that names this executor's launch", () =>
    Effect.gen(function* () {
      const h = harness("ready", { launchId: "launch_a" });
      const answer = yield* h.stop({
        ownerUserId: "user_owner",
        completion: { ...completion, launchId: "launch_a" },
      });
      expect(answer.completion).toEqual({ outcome: "accepted" });
      expect(h.attestations).toEqual([
        expect.objectContaining({
          runId: "run_1",
          executorId: "container-1",
          launchId: "launch_a",
        }),
      ]);
    }),
  );

  it.effect("ignores a seal of another launch, even on the same resource", () =>
    Effect.gen(function* () {
      // A seal never transfers to another physical executor.
      const h = harness("ready", { launchId: "launch_b" });
      const answer = yield* h.stop({
        ownerUserId: "user_owner",
        completion: { ...completion, launchId: "launch_a" },
      });
      expect(answer.completion).toMatchObject({
        outcome: "ignored",
        detail: expect.stringContaining("not this executor's launch launch_b"),
      });
      expect(h.attestations).toEqual([]);
    }),
  );

  it.effect("ignores an attestation that names no launch when the create named one", () =>
    Effect.gen(function* () {
      const h = harness("ready", { launchId: "launch_b" });
      const answer = yield* h.stop({ ownerUserId: "user_owner", completion });
      expect(answer.completion).toMatchObject({
        outcome: "ignored",
        detail: expect.stringContaining("names no launch"),
      });
      expect(h.attestations).toEqual([]);
    }),
  );

  it.effect("ignores a launch it cannot match: the create named none", () =>
    Effect.gen(function* () {
      const h = harness("ready");
      const answer = yield* h.stop({
        ownerUserId: "user_owner",
        completion: { ...completion, launchId: "launch_a" },
      });
      expect(answer.completion).toMatchObject({ outcome: "ignored" });
      expect(h.attestations).toEqual([]);
    }),
  );
});
