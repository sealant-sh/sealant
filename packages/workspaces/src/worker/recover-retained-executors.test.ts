/**
 * Recovery of retained executors (review 2, decision 3): a capture executor kept because its disk
 * holds unsaved work is brought back on its own disk where the runtime can (Docker), drained with
 * a FINAL flush and only then removed; where it cannot (Kubernetes, MicroVM) it is reported and
 * stays retained; evidence that arrived since (an attestation) releases it without recovery.
 */
import { describe, expect, it, vi } from "@effect/vitest";
import { CredentialCipherError } from "@sealant/credentials";
import {
  WorkspaceAttemptRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceAttemptRepoService,
  type WorkspaceCaptureDrain,
  type WorkspaceCaptureDrainRepoService,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceRepoService,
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
  attemptSnapshotRow,
  captureDrainRow,
  runtimeInstanceRow,
} from "@sealant/db/testing/rows";
import { Effect, Layer, Fiber } from "effect";

import { cases } from "../runtime/docker-runtime-adapter.golden-fixture.js";
import {
  runtimeRecoveryTakesSecretEnv,
  runtimeRestartsRetainedExecutors,
} from "../runtime/executor-preservation.js";
import { type PromiseStop, effectCalls } from "../runtime/runtime-adapter.fixture.js";
import {
  removalPending,
  type RuntimeAdapter,
  type RuntimeAdapterInspectResult,
  type RuntimeAdapterRecoverResult,
} from "../runtime/runtime-adapter.js";
import type { SealantTargetDerivationOptions } from "../sealantd/target.js";
import { captureStatus, fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import { EMPTY_CAPTURE_DRAIN_ENTRY, inMemoryCaptureDrainLedger } from "./capture-drain.js";
import {
  nextRecoveryDelayMs,
  recoverRetainedExecutorsEffect,
  type RecoveryBounds,
} from "./recover-retained-executors.js";

const NOW = Date.parse("2026-09-28T00:00:00.000Z");

const instance = (overrides: Partial<WorkspaceRuntimeInstance> = {}): WorkspaceRuntimeInstance => ({
  imageScope: null,
  publication: null,
  publicationId: null,
  runId: "run_1",
  status: "failed",
  adapter: "docker",
  resourceId: "container-1",
  reference: "sealant-run-1",
  // `docker-exec://` needs no client TLS: the drain can reach it.
  endpoint: "docker-exec://container-1/run/sealant/control.sock",
  errorCode: "runtime-exited",
  errorMessage: "exited 75",
  stopReason: null,
  launchCredentialInjections: null,
  launchedAt: new Date(NOW - 60_000),
  finishedAt: null,
  runtimeDeadlineAt: null,
  launchOwner: null,
  launchLeaseExpiresAt: null,
  daemonImage: "ghcr.io/sealant-sh/sealantd:0.19.0",
  daemonRecoveryBoot: true,
  hostVmDataDiskPath: null,
  hostVmBaseImageDigest: null,
  captureClaimedAt: null,
  hostVmRunnerEgress: null,
  controlScope: null,
  launchTraceparent: null,
  launchTracestate: null,
  removedAt: null,
  sourceKind: "capture",
  createdAt: new Date(NOW - 60_000),
  updatedAt: new Date(NOW - 60_000),
  ...overrides,
});

const harness = (input: {
  readonly adapterId?: RuntimeAdapter["id"];
  readonly inspect: RuntimeAdapterInspectResult;
  readonly recover?: () => Promise<RuntimeAdapterRecoverResult>;
  readonly daemon?: ReturnType<typeof fakeCaptureDaemon>;
  readonly attempts?: number;
  /** The sealed capture token kept at launch; `null` = none was kept. Default: one was. */
  readonly captureTokenSealed?: string | null;
  /** What the launch recorded of the executor (its daemon build). */
  readonly instance?: Partial<WorkspaceRuntimeInstance>;
  readonly targetOptions?: SealantTargetDerivationOptions;
  /** The runtime's removal of the executor, in place of one that succeeds. */
  readonly stop?: PromiseStop;
  /** Bounds on the attempt's runtime calls, over the defaults. */
  readonly bounds?: Partial<RecoveryBounds>;
  /** The runtime answers for an executor nothing was started on (`recoverAnswersUnstarted`). */
  readonly recoverAnswersUnstarted?: boolean;
  /** A capture status sealant recorded from the executor (`last_status`). */
  readonly lastStatus?: Readonly<Record<string, unknown>>;
  /** The launch id its create named (`standby:<id>` for a standby); default none. */
  readonly launchId?: string | null;
  /** The launch's stored blueprint; absent, the sweep has no attempt repository at all. */
  readonly blueprintPayload?: ReturnType<typeof attemptSnapshotRow>["blueprintPayload"];
}) => {
  const order: string[] = [];
  const ledger = inMemoryCaptureDrainLedger({ now: () => NOW });
  Effect.runSync(ledger.markRetained("run_1", "executor exited · exit 75"));
  const attempts: Array<{ runId: string; error: string | null; nextRecoveryAt: Date }> = [];
  const row = captureDrainRow({
    runId: "run_1",
    retainedAt: new Date(NOW - 1_000),
    recoveryAttempts: input.attempts ?? 0,
    captureTokenSealed:
      input.captureTokenSealed === undefined ? "sealed:token" : input.captureTokenSealed,
    ...(input.lastStatus === undefined ? {} : { lastStatus: input.lastStatus }),
  });
  const drains = fakeService<
    WorkspaceCaptureDrainRepoService &
      WorkspaceCaptureObservationRepoService &
      WorkspaceCaptureDeletionRepoService &
      WorkspaceCaptureRecoveryRepoService
  >({
    listRetainedDue: () => Effect.succeed([row]),
    recordRecoveryAttempt: (request: {
      runId: string;
      error: string | null;
      nextRecoveryAt: Date;
    }) =>
      Effect.sync(() => {
        attempts.push(request);
      }),
  });
  const markStopped = vi.fn((request: { runId: string; stopReason: string }) =>
    Effect.succeed(instance({ runId: request.runId, status: "stopped" })),
  );
  const instances = fakeService<
    WorkspaceRuntimeInstanceRepoService &
      WorkspaceRuntimeLaunchRepoService &
      WorkspaceRuntimeRemainsRepoService
  >({
    getRuntimeInstanceByRunId: () =>
      Effect.succeed(instance({ adapter: input.adapterId ?? "docker", ...input.instance })),
    markStopped,
    markRemoved: () => Effect.void,
  });
  // A stop the test gives keeps its own parameters (one that takes the signal is handed it).
  const stop: PromiseStop =
    input.stop ??
    (async (request) => ({
      adapter: input.adapterId ?? ("docker" as const),
      resourceId: request.resourceId,
      outcome: "stopped" as const,
    }));
  const parkRetained = vi.fn(async () => {
    order.push("park");
    return { stopped: ["sealant-run-1-docker"] };
  });
  const recover = vi.fn(async () => {
    order.push("recover");
    return (input.recover ?? (async () => ({ outcome: "restarted" as const })))();
  });
  const inspect = vi.fn(async () => input.inspect);
  const staged: Array<{ runId: string; secretEnv: Readonly<Record<string, string>> }> = [];
  const stager = {
    stage: () => Promise.reject(new Error("unused")),
    removeSecretEnv: vi.fn(async () => {
      order.push("remove-secret-env");
    }),
    removeAll: async () => undefined,
    restageSecretEnv: vi.fn(async (runId: string, secretEnv: Readonly<Record<string, string>>) => {
      order.push("restage");
      staged.push({ runId, secretEnv });
    }),
  };
  const credentialCipher = {
    encrypt: () => Effect.die("unused"),
    decrypt: (sealed: string) =>
      sealed === "sealed:token"
        ? Effect.succeed(JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mend-capture-token" }))
        : // As the real cipher answers a seal under another key: a typed failure.
          Effect.fail(
            new CredentialCipherError({ operation: "decrypt", message: "cannot unseal" }),
          ),
  };
  const adapter: RuntimeAdapter = {
    id: input.adapterId ?? "docker",
    supports: () => ({ supported: true }),
    ...effectCalls({
      launch: async () => {
        throw new Error("unused");
      },
      stop,
      inspect,
      recover,
      parkRetained,
    }),

    ...(input.recoverAnswersUnstarted === true ? { recoverAnswersUnstarted: true } : {}),
  };
  const daemon = input.daemon ?? fakeCaptureDaemon(["unreachable"]);
  const blueprintPayload = input.blueprintPayload;
  const launchId = input.launchId ?? null;
  const run = () =>
    recoverRetainedExecutorsEffect({
      runtimeAdapters: [adapter],
      captureDrain: {
        ledger,
        settings: {
          pollIntervalMs: 1,
          stallWindowMs: 1_000,
          unreachableWindowMs: 1_000,
          requestTimeoutMs: 1_000,
        },
        budgetMs: 200,
      },
      backoff: { baseMs: 60_000, maxMs: 3_600_000 },
      now: () => NOW,
      credentialCipher,
      ...(input.bounds === undefined ? {} : { bounds: input.bounds }),
      launchMaterialStager: stager,
      ...(input.targetOptions === undefined ? {} : { targetOptions: input.targetOptions }),
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mergeAll(
            Layer.succeed(WorkspaceCaptureDrainRepo, drains),
            Layer.succeed(WorkspaceCaptureObservationRepo, drains),
            Layer.succeed(WorkspaceCaptureDeletionRepo, drains),
            Layer.succeed(WorkspaceCaptureRecoveryRepo, drains),
          ),
          Layer.mergeAll(
            Layer.mergeAll(
              Layer.succeed(WorkspaceRuntimeInstanceRepo, instances),
              Layer.succeed(WorkspaceRuntimeLaunchRepo, instances),
              Layer.succeed(WorkspaceRuntimeRemainsRepo, instances),
            ),
            Layer.succeed(WorkspaceRuntimeLaunchRepo, instances),
            Layer.succeed(WorkspaceRuntimeRemainsRepo, instances),
          ),
          daemon.layer,
          Layer.succeed(
            WorkspaceAttemptRepo,
            // Without a blueprint the run has no launch on record.
            fakeService<WorkspaceAttemptRepoService>(
              blueprintPayload === undefined
                ? {
                    getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
                    getAttemptById: () => Effect.succeed(undefined),
                  }
                : {
                    getAttemptSnapshotByRunId: () =>
                      Effect.succeed(attemptSnapshotRow({ blueprintPayload })),
                    getAttemptById: () => Effect.succeed(attemptRow({ launchId })),
                  },
            ),
          ),
        ),
      ),
    );
  return {
    run,
    ledger,
    attempts,
    // The adapter's own call, a spy of the stop above.
    stop: adapter.stop,
    inspect,
    recover,
    parkRetained,
    markStopped,
    daemon,
    staged,
    order,
  };
};

describe("recoverRetainedExecutorsEffect", () => {
  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "restarts a retained Docker executor on its own disk, drains it with FINAL, then removes it",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([
          captureStatus({ pending: 3, uploadedBytes: 1 }),
          savedStatus(),
        ]);
        const h = harness({ inspect: { state: "exited", exitCode: 75 }, daemon });

        const outcomes = yield* h.run();

        expect(outcomes.get("run_1")).toBe("released");
        expect(h.recover).toHaveBeenCalledWith({
          resourceId: "container-1",
          reference: "sealant-run-1",
        });
        expect(daemon.flushRequests).toContainEqual(expect.objectContaining({ kind: "final" }));
        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(h.markStopped).toHaveBeenCalledWith({ runId: "run_1", stopReason: "failed" });
        expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeUndefined();
        expect(h.ledger.store.rows.get("run_1")?.observation).toMatchObject({
          state: "stopped",
          detail: expect.stringContaining("final flush complete"),
        });
      }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "gives up a removal that runs past its bound, and the runtime work it started with it (review 9 #8)",
    () =>
      Effect.gen(function* () {
        const given: AbortSignal[] = [];
        const h = harness({
          inspect: { state: "exited", exitCode: 75 },
          daemon: fakeCaptureDaemon([savedStatus()]),
          // The runtime never answers, as a `docker rm` stuck on its daemon would not.
          stop: (_request, options) =>
            new Promise((_resolve, reject) => {
              if (options?.signal === undefined) return;
              given.push(options.signal);
              options.signal.addEventListener("abort", () => reject(new Error("killed")));
            }),
          bounds: { removeMs: 20 },
        });

        yield* h.run();

        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(given).toHaveLength(1);
        expect(given[0]?.aborted).toBe(true);
      }),
  );

  it.effect("stops what runs beside an ended retained executor before anything else (e2e 5)", () =>
    Effect.gen(function* () {
      // e2e 5: a kept executor's Docker sidecar was still up 28 minutes later.
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => ({ outcome: "unsupported", detail: "cannot restart" }),
      });

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.parkRetained).toHaveBeenCalledWith({
        resourceId: "container-1",
        reference: "sealant-run-1",
      });
      expect(h.order[0]).toBe("park");
      // Its disk is kept: nothing removed it.
      expect(h.stop).not.toHaveBeenCalled();
    }),
  );

  it.effect("parks nothing beside an executor that is still running", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "running" },
        daemon: fakeCaptureDaemon([savedStatus()]),
      });
      yield* h.run();
      expect(h.parkRetained).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "stages the launch's capture token again before the restart, and removes it after",
    () =>
      Effect.gen(function* () {
        const h = harness({
          inspect: { state: "exited", exitCode: 75 },
          daemon: fakeCaptureDaemon([savedStatus()]),
        });
        expect((yield* h.run()).get("run_1")).toBe("released");
        expect(h.staged).toEqual([
          { runId: "run_1", secretEnv: { SEALANT_CAPTURE_TOKEN: "mend-capture-token" } },
        ]);
        expect(h.order).toEqual(["park", "restage", "recover", "remove-secret-env"]);
      }),
  );

  it.effect(
    "never starts an executor whose capture token was not kept: not recoverable · no capture token",
    () =>
      Effect.gen(function* () {
        // A restart boots with the environment it was created with; the token's file was removed
        // once it was ready. A boot without the token would exit, not save: it is not started.
        const h = harness({ inspect: { state: "exited", exitCode: 75 }, captureTokenSealed: null });
        expect((yield* h.run()).get("run_1")).toBe("retained");
        expect(h.recover).not.toHaveBeenCalled();
        expect(h.stop).not.toHaveBeenCalled();
        expect(h.attempts[0]?.error).toMatch(/^not recoverable · no capture token/);
      }),
  );

  it.effect("never starts an executor whose kept capture token cannot be unsealed", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        captureTokenSealed: "sealed:under-another-key",
      });
      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.attempts[0]?.error).toContain("cannot be unsealed");
    }),
  );

  // Live: the drain polls the daemon and measures its windows on the real clock.
  it.live(
    "keeps a recovered executor whose final flush is still shipping and comes back soon",
    () =>
      Effect.gen(function* () {
        let uploaded = 0;
        const daemon = fakeCaptureDaemon(
          Array.from({ length: 400 }, () => {
            uploaded += 1;
            return captureStatus({ pending: 2, uploadedBytes: uploaded });
          }),
        );
        const h = harness({ inspect: { state: "exited", exitCode: 75 }, daemon, attempts: 4 });

        expect((yield* h.run()).get("run_1")).toBe("retained");
        expect(h.stop).not.toHaveBeenCalled();
        // Moving: the next attempt follows the base delay, not the long backoff.
        expect(h.attempts[0]?.nextRecoveryAt.getTime()).toBe(NOW + 60_000);
      }),
  );

  it.effect("reports a Pod it cannot restart, keeps it, and backs off", () =>
    Effect.gen(function* () {
      const h = harness({
        adapterId: "k8s",
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => ({ outcome: "unsupported", detail: "a Pod cannot be restarted" }),
        attempts: 2,
      });

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.attempts).toEqual([
        {
          runId: "run_1",
          error: "a Pod cannot be restarted",
          nextRecoveryAt: new Date(
            NOW + nextRecoveryDelayMs(2, { baseMs: 60_000, maxMs: 3_600_000 }),
          ),
        },
      ]);
      expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeDefined();
    }),
  );

  it.effect("keeps an executor whose restart failed, and backs off", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: () => Promise.reject(new Error("docker start: no space left on device")),
      });

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.attempts[0]?.error).toContain("no space left on device");
    }),
  );

  it.effect(
    "releases a retained executor the control plane attested complete, without restarting it",
    () =>
      Effect.gen(function* () {
        const h = harness({ inspect: { state: "exited", exitCode: 75 } });
        const row = h.ledger.store.rows.get("run_1");
        if (row === undefined) throw new Error("no row");
        row.entry = {
          ...row.entry,
          completionAttested: {
            executorId: "container-1",
            epoch: 2,
            captureN: 17,
            atMs: NOW,
            by: "user_1",
          },
        };

        expect((yield* h.run()).get("run_1")).toBe("released");
        expect(h.recover).not.toHaveBeenCalled();
        expect(h.stop).toHaveBeenCalledTimes(1);
      }),
  );

  // Review 6 #3: the release is decided on the evidence as it stands after the parking, not on
  // what was read before it: a failure recorded meanwhile revokes the attestation.
  it.effect("does not release on an attestation revoked while what runs beside it was parked", () =>
    Effect.gen(function* () {
      const h = harness({ inspect: { state: "exited", exitCode: 75 } });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.entry = {
        ...row.entry,
        completionAttested: {
          executorId: "container-1",
          epoch: 2,
          captureN: 17,
          atMs: NOW,
          by: "user_1",
        },
      };
      h.parkRetained.mockImplementation(async () => {
        await Effect.runPromise(
          h.ledger.recordStatus(
            "run_1",
            captureStatus({
              epoch: 2,
              headN: 17,
              complete: false,
              incompleteReason: "snapshot-failed",
            }),
            NOW,
          ),
        );
        return { stopped: [] };
      });

      expect((yield* h.run()).get("run_1")).not.toBe("released");
      expect(h.stop).not.toHaveBeenCalled();
    }),
  );

  it.effect("does not release on an attestation about another executor", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => ({ outcome: "unsupported", detail: "test" }),
      });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.entry = {
        ...EMPTY_CAPTURE_DRAIN_ENTRY,
        retained: row.entry.retained,
        completionAttested: {
          executorId: "container-OTHER",
          epoch: 2,
          captureN: 17,
          atMs: NOW,
          by: "user_1",
        },
      };

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.stop).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "never removes a RUNNING retained executor on recorded evidence: it drains it first (review 4 #1)",
    () =>
      Effect.gen(function* () {
        // A seal of capture 41 is on record; sealant's newer observation says the FINAL failed to
        // snapshot. The executor still runs: the stale seal must not delete it without a drain.
        const failed = captureStatus({
          epoch: 3,
          headN: 41,
          complete: false,
          incompleteReason: "snapshot-failed",
          unreadable: 1,
        });
        const h = harness({
          inspect: { state: "running" },
          recover: async () => ({ outcome: "running" }),
          daemon: fakeCaptureDaemon([failed]),
        });
        const row = h.ledger.store.rows.get("run_1");
        if (row === undefined) throw new Error("no row");
        row.entry = {
          ...row.entry,
          last: failed,
          lastAtMs: NOW,
          completionAttested: {
            executorId: "container-1",
            epoch: 3,
            captureN: 41,
            sealedAtMs: NOW - 3_600_000,
            atMs: NOW,
            by: "user_1",
          },
        };

        expect((yield* h.run()).get("run_1")).toBe("retained");
        expect(h.daemon.connect).toHaveBeenCalled();
        expect(h.daemon.flushRequests[0]).toMatchObject({ kind: "final" });
        expect(h.stop).not.toHaveBeenCalled();
      }),
  );

  it.effect(
    "removes a running retained executor once a drain of it reads the final flush complete",
    () =>
      Effect.gen(function* () {
        const h = harness({
          inspect: { state: "running" },
          recover: async () => ({ outcome: "running" }),
          daemon: fakeCaptureDaemon([savedStatus({ epoch: 3, headN: 42 })]),
        });
        const row = h.ledger.store.rows.get("run_1");
        if (row === undefined) throw new Error("no row");
        // Even an attestation that would cover it is not what lets a running executor go.
        row.entry = {
          ...row.entry,
          completionAttested: {
            executorId: "container-1",
            epoch: 3,
            captureN: 41,
            atMs: NOW,
            by: "user_1",
          },
        };

        expect((yield* h.run()).get("run_1")).toBe("released");
        expect(h.daemon.flushRequests[0]).toMatchObject({ kind: "final" });
        expect(h.stop).toHaveBeenCalledTimes(1);
      }),
  );

  it.effect(
    "removes an executor whose recovery boot found nothing to save, and records why (e2e 6)",
    () =>
      Effect.gen(function* () {
        // e2e 6: an executor that died at its first plan request never materialized; every recovery
        // boot refused it ("not this executor's continuation", exit 75) and it was kept forever.
        // sealantd now says so (exit 76): nothing ran on it, so nothing is lost by removing it.
        const said = "sealantd boot: nothing to save: never materialized (/workspace/repo)";
        const h = harness({
          inspect: { state: "exited", exitCode: 1 },
          recover: async () => ({ outcome: "nothing-to-save", detail: said }),
        });
        expect((yield* h.run()).get("run_1")).toBe("released");
        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(h.ledger.store.rows.get("run_1")?.observation).toEqual({
          state: "stopped",
          detail: expect.stringContaining(said),
        });
        expect(h.ledger.store.rows.get("run_1")?.observation?.detail).toContain(
          "never materialized a capture, so no user code ran on it",
        );
        expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeUndefined();
      }),
  );

  it.effect("keeps an executor whose recovery boot exits 75: not saved", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => {
          throw new Error(
            "Workspace container 'sealant-run-1' exited during boot before its control socket was ready (status: exited, exitCode: 75).",
          );
        },
      });
      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.stop).not.toHaveBeenCalled();
    }),
  );

  it.effect("says loudly when a retained executor is gone, and ends the retention", () =>
    Effect.gen(function* () {
      const h = harness({ inspect: { state: "missing" } });

      expect((yield* h.run()).get("run_1")).toBe("lost");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.ledger.store.rows.get("run_1")?.observation?.state).toBe("gone");
      expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeUndefined();
    }),
  );
});

// Review 7 #5 (decision 21): recovery admission honours a removal another path holds or made.
describe("recoverRetainedExecutorsEffect · an executor whose removal is held (review 7 #5)", () => {
  it.effect("never starts an executor whose removal another path holds, and comes back soon", () =>
    Effect.gen(function* () {
      const h = harness({ inspect: { state: "exited", exitCode: 75 } });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.deletion = {
        state: "deleting",
        token: "another-deleter",
        evidenceVersion: row.entry.evidenceVersion ?? 0,
        expiresAtMs: NOW + 60_000,
      };

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.attempts.at(-1)).toMatchObject({
        error: "another path is removing the executor right now",
        nextRecoveryAt: new Date(NOW + 60_000),
      });
    }),
  );

  it.effect("never starts an executor another path removed, and ends its retention", () =>
    Effect.gen(function* () {
      const h = harness({ inspect: { state: "exited", exitCode: 75 } });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.deletion = {
        state: "deleted",
        token: "another-deleter",
        evidenceVersion: row.entry.evidenceVersion ?? 0,
        expiresAtMs: Number.POSITIVE_INFINITY,
      };

      expect((yield* h.run()).get("run_1")).toBe("released");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeUndefined();
    }),
  );

  it.effect("starts an executor whose removal's hold lapsed (its deleter died), voiding it", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => ({ outcome: "unsupported", detail: "cannot restart" }),
      });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.deletion = {
        state: "deleting",
        token: "a-dead-deleter",
        evidenceVersion: row.entry.evidenceVersion ?? 0,
        expiresAtMs: NOW - 1,
      };

      yield* h.run();
      expect(h.recover).toHaveBeenCalledOnce();
      expect(h.ledger.store.rows.get("run_1")?.deletion).toBeUndefined();
    }),
  );

  it.effect("removes a released executor under its own ticket and records it deleted", () =>
    Effect.gen(function* () {
      const h = harness({ inspect: { state: "exited", exitCode: 75 } });
      const row = h.ledger.store.rows.get("run_1");
      if (row === undefined) throw new Error("no row");
      row.entry = {
        ...row.entry,
        completionAttested: {
          executorId: "container-1",
          epoch: 2,
          captureN: 17,
          atMs: NOW,
          by: "u",
        },
      };

      expect((yield* h.run()).get("run_1")).toBe("released");
      expect(h.stop).toHaveBeenCalledOnce();
      expect(h.ledger.store.rows.get("run_1")?.deletion?.state).toBe("deleted");
    }),
  );
});

// Boat is recovered by the sweep like a MicroVM whose daemon ended on a live VM: the guard that
// left it to Boat's own close is gone. Its agent takes the capture token with the request.
describe("recoverRetainedExecutorsEffect · a Boat VM (the shared recovery, no close of its own)", () => {
  const boat = {
    adapterId: "boat" as const,
    instance: { endpoint: "wss://fixture-8080.on.boat.dev/sealant/control" },
    targetOptions: { boatConnectMaterial: () => Effect.succeed({}) },
  };

  it.effect(
    "hands the agent the kept capture token, drains the daemon it restarted and removes the VM",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([savedStatus()]);
        const h = harness({ ...boat, inspect: { state: "exited", platformEnded: false }, daemon });

        expect((yield* h.run()).get("run_1")).toBe("released");

        expect(h.recover).toHaveBeenCalledWith({
          resourceId: "container-1",
          reference: "sealant-run-1",
          runId: "run_1",
          secretEnv: { SEALANT_CAPTURE_TOKEN: "mend-capture-token" },
        });
        // Nothing is staged on the worker's host for a VM: the token went with the request.
        expect(h.staged).toEqual([]);
        expect(daemon.flushRequests).toContainEqual(expect.objectContaining({ kind: "final" }));
        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(h.ledger.store.rows.get("run_1")?.deletion?.state).toBe("deleted");
      }),
  );

  it.effect(
    "removes a VM whose recovery answers that nothing ran on it, without a drain, and records why",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([savedStatus()]);
        const h = harness({
          ...boat,
          inspect: { state: "exited", platformEnded: false },
          daemon,
          recover: async () => ({
            outcome: "nothing-to-save",
            detail: "no launch was ever pushed to the agent of Boat VM bx_23456789",
          }),
        });

        expect((yield* h.run()).get("run_1")).toBe("released");

        expect(daemon.calls).toEqual([]);
        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(h.markStopped).toHaveBeenCalledWith({ runId: "run_1", stopReason: "failed" });
        const observation = h.ledger.store.rows.get("run_1")?.observation;
        expect(observation?.state).toBe("stopped");
        expect(observation?.detail).toContain("no launch was ever pushed");
      }),
  );

  it.effect(
    "keeps a VM whose agent refused the recovery: never drained, never removed, counted on the backoff",
    () =>
      Effect.gen(function* () {
        const daemon = fakeCaptureDaemon([savedStatus()]);
        const h = harness({
          ...boat,
          inspect: { state: "exited", platformEnded: false },
          daemon,
          attempts: 2,
          recover: async () => ({
            outcome: "unsupported",
            detail: "the agent of Boat VM bx_23456789 refused the recovery (recover-state-unknown)",
          }),
        });

        expect((yield* h.run()).get("run_1")).toBe("retained");

        expect(daemon.calls).toEqual([]);
        expect(h.stop).not.toHaveBeenCalled();
        expect(h.markStopped).not.toHaveBeenCalled();
        expect(h.ledger.store.rows.get("run_1")?.entry.retained).toBeDefined();
        expect(h.attempts).toEqual([
          {
            runId: "run_1",
            error: expect.stringContaining("recover-state-unknown"),
            nextRecoveryAt: new Date(
              NOW + nextRecoveryDelayMs(2, { baseMs: 60_000, maxMs: 3_600_000 }),
            ),
          },
        ]);
      }),
  );

  it.effect(
    "keeps the retention, records nothing removed and asks again soon when the runtime accepted the removal and has not finished it",
    () =>
      Effect.gen(function* () {
        const h = harness({
          ...boat,
          inspect: { state: "exited", platformEnded: false },
          daemon: fakeCaptureDaemon([savedStatus()]),
          stop: async () => {
            throw removalPending(new Error("the provider is still deleting it"));
          },
        });

        expect((yield* h.run()).get("run_1")).toBe("retained");

        expect(h.stop).toHaveBeenCalledTimes(1);
        expect(h.markStopped).not.toHaveBeenCalled();
        const row = h.ledger.store.rows.get("run_1");
        expect(row?.entry.retained).toBeDefined();
        // The removal stays issued, its hold ended: settled from the runtime by the next attempt.
        expect(row?.deletion?.state).toBe("deleting-issued");
        expect(row?.observation?.state).not.toBe("stopped");
        expect(h.attempts).toEqual([
          {
            runId: "run_1",
            error: expect.stringContaining("has not finished it"),
            nextRecoveryAt: new Date(NOW + 60_000),
          },
        ]);
      }),
  );

  it.effect("reports a VM Boat no longer has as lost, and asks nothing of it", () =>
    Effect.gen(function* () {
      const h = harness({ ...boat, inspect: { state: "missing" } });

      expect((yield* h.run()).get("run_1")).toBe("lost");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.ledger.store.rows.get("run_1")?.observation?.state).toBe("gone");
    }),
  );
});

const unstarted = async () =>
  ({ outcome: "nothing-to-save", detail: "no launch was ever pushed to it" }) as const;

describe("recoverRetainedExecutorsEffect · a runtime that answers for an executor nothing was started on", () => {
  it.effect.each([
    ["its daemon predates the recovery boot", { instance: { daemonRecoveryBoot: false } }],
    ["sealant cannot tell its daemon's build", { instance: { daemonRecoveryBoot: null } }],
    ["no capture token was kept", { captureTokenSealed: null }],
    ["its capture token cannot be unsealed", { captureTokenSealed: "sealed:other" }],
  ] as const)("is asked even when %s, and told what the launch recorded", ([_name, gate]) =>
    Effect.gen(function* () {
      const h = harness({
        adapterId: "boat",
        inspect: { state: "exited", platformEnded: false },
        recover: unstarted,
        recoverAnswersUnstarted: true,
        ...gate,
      });

      expect((yield* h.run()).get("run_1")).toBe("released");

      const kept = !("captureTokenSealed" in gate);
      expect(h.recover).toHaveBeenCalledWith({
        resourceId: "container-1",
        reference: "sealant-run-1",
        // Its token goes with the request when one was kept and unsealed; none is invented.
        ...(kept
          ? { runId: "run_1", secretEnv: { SEALANT_CAPTURE_TOKEN: "mend-capture-token" } }
          : {}),
        daemonRecoveryBoot: "instance" in gate ? gate.instance.daemonRecoveryBoot : true,
      });
      expect(h.stop).toHaveBeenCalledTimes(1);
      expect(h.staged).toEqual([]);
    }),
  );

  it.effect.each([
    [
      "its daemon predates the recovery boot",
      { instance: { daemonRecoveryBoot: false } },
      "predates",
    ],
    ["no capture token was kept", { captureTokenSealed: null }, "no capture token"],
  ] as const)(
    "leaves a runtime that does not declare it unasked when %s, as always",
    ([_name, gate, reason]) =>
      Effect.gen(function* () {
        for (const adapterId of ["docker", "microvm"] as const) {
          const h = harness({
            adapterId,
            inspect: { state: "exited", exitCode: 75 },
            recover: unstarted,
            ...gate,
          });
          expect((yield* h.run()).get("run_1")).toBe("retained");
          expect(h.recover).not.toHaveBeenCalled();
          expect(h.stop).not.toHaveBeenCalled();
          expect(h.attempts).toEqual([
            expect.objectContaining({ error: expect.stringContaining(reason) }),
          ]);
        }
      }),
  );

  it.effect("hands a runtime that does not declare it nothing of the daemon's build", () =>
    Effect.gen(function* () {
      const h = harness({
        adapterId: "microvm",
        inspect: { state: "exited", exitCode: 75 },
        recover: unstarted,
      });
      yield* h.run();
      expect(h.recover).toHaveBeenCalledWith({
        resourceId: "container-1",
        reference: "sealant-run-1",
        runId: "run_1",
        secretEnv: { SEALANT_CAPTURE_TOKEN: "mend-capture-token" },
      });
    }),
  );
});

describe("recoverRetainedExecutorsEffect · a host VM whose recovery boot says nothing to save (§6.2)", () => {
  // The golden capture launch names worktree wt_1; a standby names none until it is bound.
  const forWorktree = cases.capture.blueprint;
  const source = forWorktree.sources.workspace;
  if (source.kind !== "capture") throw new Error("the golden capture case is not capture-sourced");
  const { worktreeId: _bound, ...unbound } = source;
  const standby = { ...forWorktree, sources: { ...forWorktree.sources, workspace: unbound } };
  const hostVm = (overrides: Omit<Parameters<typeof harness>[0], "inspect" | "adapterId">) =>
    harness({
      adapterId: "host-vm",
      inspect: { state: "exited", platformEnded: false },
      recover: async () => ({
        outcome: "nothing-to-save",
        detail: "sealantd boot: nothing to save",
      }),
      ...overrides,
    });

  it.effect("releases the disk of a standby nobody ever claimed", () =>
    Effect.gen(function* () {
      const h = hostVm({ blueprintPayload: standby, launchId: "standby:wt-pool-3" });
      expect((yield* h.run()).get("run_1")).toBe("released");
      expect(h.stop).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect.each([
    [
      "an ordinary session named no worktree (the channel names it at boot)",
      { blueprintPayload: standby, launchId: "launch_7f3", instance: { launchedAt: null } },
      "a session's, not a standby's",
    ],
    [
      "a session named no launch at all",
      { blueprintPayload: standby, launchId: null },
      "a session's, not a standby's",
    ],
    [
      "its launch named a worktree",
      { blueprintPayload: forWorktree, launchId: "standby:wt-pool-3" },
      "named a worktree",
    ],
    [
      "a claim of it was asked for",
      {
        blueprintPayload: standby,
        launchId: "standby:wt-pool-3",
        instance: { captureClaimedAt: new Date(NOW - 5_000) },
      },
      "a claim of it was asked for",
    ],
    [
      "sealant recorded a status naming its work",
      {
        blueprintPayload: standby,
        launchId: "standby:wt-pool-3",
        lastStatus: { epoch: 2, worktreeId: "wt_7", headN: 3 },
      },
      "naming its work",
    ],
    ["its launch cannot be read", {}, "cannot read"],
  ] as const)("keeps the disk when %s, whatever the guest said", ([_name, overrides, why]) =>
    Effect.gen(function* () {
      const h = hostVm(overrides);
      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.attempts).toEqual([
        expect.objectContaining({ error: expect.stringContaining(why) }),
      ]);
    }),
  );

  it.effect("still believes the 76 of a runtime whose guest does not send it (Docker)", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        recover: async () => ({
          outcome: "nothing-to-save",
          detail: "sealantd boot: nothing to save",
        }),
      });
      expect((yield* h.run()).get("run_1")).toBe("released");
    }),
  );
});

describe("which runtimes restart a retained executor, and how it gets its capture token", () => {
  it.each([
    ["docker", true, false],
    ["microvm", true, true],
    ["boat", true, true],
    ["host-vm", true, true],
    ["k8s", false, false],
    ["k3s", false, false],
    ["cloudflare", false, false],
    [null, false, false],
  ] as const)("%s", (adapter, restarts, takesSecretEnv) => {
    expect(runtimeRestartsRetainedExecutors(adapter)).toBe(restarts);
    expect(runtimeRecoveryTakesSecretEnv(adapter)).toBe(takesSecretEnv);
  });
});

describe("nextRecoveryDelayMs", () => {
  it("doubles from the base and stops at the maximum", () => {
    const backoff = { baseMs: 60_000, maxMs: 3_600_000 };
    expect(nextRecoveryDelayMs(0, backoff)).toBe(60_000);
    expect(nextRecoveryDelayMs(3, backoff)).toBe(480_000);
    expect(nextRecoveryDelayMs(50, backoff)).toBe(3_600_000);
  });
});

describe("recoverRetainedExecutorsEffect · a daemon without the recovery boot (review 3 #8)", () => {
  it.effect.each([
    {
      name: "predates it",
      recorded: { daemonImage: "ghcr.io/sealant-sh/sealantd:0.18.2", daemonRecoveryBoot: false },
      reason: "predates sealantd's recovery boot",
    },
    {
      name: "is of an unknown build",
      recorded: { daemonImage: null, daemonRecoveryBoot: null },
      reason: "sealant cannot tell whether its daemon",
    },
  ])("keeps an ended executor whose daemon $name, and never starts it", (scenario) =>
    Effect.gen(function* () {
      // Review 3 #8: recovery copied the marker in and ran `docker start` whatever the image; a
      // daemon without the recovery boot ran its ordinary boot over the unsaved work.
      const h = harness({
        inspect: { state: "exited", exitCode: 75 },
        instance: scenario.recorded,
      });

      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.recover).not.toHaveBeenCalled();
      expect(h.staged).toEqual([]);
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.attempts).toEqual([
        expect.objectContaining({
          runId: "run_1",
          error: expect.stringContaining(scenario.reason),
        }),
      ]);
    }),
  );

  it.effect("still drains a daemon that runs, whatever its build (nothing is restarted)", () =>
    Effect.gen(function* () {
      const h = harness({
        inspect: { state: "running" },
        recover: async () => ({ outcome: "running" }),
        daemon: fakeCaptureDaemon([savedStatus()]),
        instance: { daemonImage: null, daemonRecoveryBoot: null },
      });
      expect((yield* h.run()).get("run_1")).toBe("released");
    }),
  );
});

describe("recoverRetainedExecutorsEffect · a MicroVM whose daemon exited on a live VM (review 3 #7)", () => {
  it.effect(
    "hands the agent the kept capture token, restarts the daemon on its disk and drains it",
    () =>
      Effect.gen(function* () {
        // Review 3 #7: MicroVM recovery was `unsupported`, so the retained VM waited out its cap.
        const daemon = fakeCaptureDaemon([savedStatus()]);
        const h = harness({
          adapterId: "microvm",
          inspect: { state: "exited", exitCode: 75 },
          daemon,
          instance: { endpoint: "wss://abc.lambda-microvm.eu-central-1.on.aws/sealant/control" },
          targetOptions: {
            controlBearerToken: "control-token",
            microvmConnectMaterial: () => Effect.succeed({}),
          },
        });

        expect((yield* h.run()).get("run_1")).toBe("released");
        expect(h.recover).toHaveBeenCalledWith({
          resourceId: "container-1",
          reference: "sealant-run-1",
          runId: "run_1",
          secretEnv: { SEALANT_CAPTURE_TOKEN: "mend-capture-token" },
        });
        // Nothing is staged on the worker's host for a VM: the token went with the request.
        expect(h.staged).toEqual([]);
        expect(daemon.flushRequests).toContainEqual(expect.objectContaining({ kind: "final" }));
      }),
  );

  it.effect("keeps a VM whose daemon lacks the recovery boot, and never asks its agent", () =>
    Effect.gen(function* () {
      const h = harness({
        adapterId: "microvm",
        inspect: { state: "exited", exitCode: 75 },
        instance: { daemonImage: "ghcr.io/sealant-sh/sealantd:0.18.2", daemonRecoveryBoot: false },
      });
      expect((yield* h.run()).get("run_1")).toBe("retained");
      expect(h.recover).not.toHaveBeenCalled();
    }),
  );
});

// Review 9 #8: retained recovery was serial, ordered by backoff, and unbounded per operation. An
// older executor's recovery RPC that took 120 s kept a MicroVM with 60 s left from ever being asked
// before the platform ended it.
describe("recovery attempts are independent, bounded and ordered by deadline (review 9 #8)", () => {
  const settings = {
    pollIntervalMs: 1_000,
    stallWindowMs: 60_000,
    unreachableWindowMs: 60_000,
    requestTimeoutMs: 60_000,
  };
  const cipher = {
    encrypt: () => Effect.die("unused"),
    decrypt: () => Effect.succeed(JSON.stringify({ SEALANT_CAPTURE_TOKEN: "token" })),
  };
  const retainedRows = (ledger: ReturnType<typeof inMemoryCaptureDrainLedger>, ids: string[]) =>
    ids.map((runId) => {
      Effect.runSync(ledger.markRetained(runId, "exit 75"));
      return captureDrainRow({
        runId,
        retainedAt: new Date(NOW - 1_000),
        recoveryAttempts: 0,
        captureTokenSealed: "sealed",
      });
    });
  const layerFor = (rows: readonly WorkspaceCaptureDrain[], deadlines: Record<string, number>) => {
    const attempts: Array<{ runId: string; error: string | null }> = [];
    const serviceLayer = Layer.mergeAll(
      Layer.succeed(
        WorkspaceAttemptRepo,
        fakeService<WorkspaceAttemptRepoService>({
          getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
          getAttemptById: () => Effect.succeed(undefined),
        }),
      ),
      Layer.mergeAll(
        Layer.succeed(
          WorkspaceCaptureDrainRepo,
          fakeService<
            WorkspaceCaptureDrainRepoService &
              WorkspaceCaptureObservationRepoService &
              WorkspaceCaptureDeletionRepoService &
              WorkspaceCaptureRecoveryRepoService
          >({}),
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
            listRetainedDue: () => Effect.succeed(rows),
            recordRecoveryAttempt: (request: { runId: string; error: string | null }) =>
              Effect.sync(() => {
                attempts.push({ runId: request.runId, error: request.error });
              }),
          }),
        ),
      ),
      Layer.mergeAll(
        Layer.succeed(
          WorkspaceRuntimeInstanceRepo,
          fakeService<
            WorkspaceRuntimeInstanceRepoService &
              WorkspaceRuntimeLaunchRepoService &
              WorkspaceRuntimeRemainsRepoService
          >({
            getRuntimeInstanceByRunId: (runId: string) =>
              Effect.succeed(
                instance({
                  runId,
                  resourceId: runId,
                  adapter: "microvm",
                  runtimeDeadlineAt: new Date(NOW + (deadlines[runId] ?? 3_600_000)),
                }),
              ),
            markStopped: (input) =>
              Effect.succeed(runtimeInstanceRow({ runId: input.runId, status: "stopped" })),
            markRemoved: () => Effect.void,
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeLaunchRepo,
          fakeService<WorkspaceRuntimeLaunchRepoService>({}),
        ),
        Layer.succeed(
          WorkspaceRuntimeRemainsRepo,
          fakeService<WorkspaceRuntimeRemainsRepoService>({}),
        ),
      ),
      fakeCaptureDaemon([savedStatus()]).layer,
    );
    return { layer: serviceLayer, attempts };
  };

  it.effect("asks a capped VM to recover at once, though an older executor's recovery stalls", () =>
    Effect.gen(function* () {
      vi.useFakeTimers();
      vi.setSystemTime(NOW);
      yield* Effect.gen(function* () {
        const ledger = inMemoryCaptureDrainLedger();
        const asked: Array<{ id: string; at: number }> = [];
        // Listed most overdue first, as the backoff orders them: the older one ahead.
        const rows = retainedRows(ledger, ["older", "urgent"]);
        const adapter: RuntimeAdapter = {
          id: "microvm",
          supports: () => ({ supported: true }),
          ...effectCalls({
            launch: async () => {
              throw new Error("unused");
            },
            stop: async () => {
              throw new Error("never saved");
            },
            inspect: async ({ resourceId }) =>
              resourceId === "urgent" && Date.now() >= NOW + 60_000
                ? { state: "missing" }
                : { state: "exited", exitCode: 75 },
            recover: async ({ resourceId }) => {
              asked.push({ id: resourceId, at: Date.now() - NOW });
              if (resourceId === "older") {
                await new Promise((resolve) => setTimeout(resolve, 120_000));
              }
              return { outcome: "unsupported", detail: "delayed agent refusal" };
            },
          }),
        };
        const { layer: serviceLayer } = layerFor(rows, { older: 3_600_000, urgent: 60_000 });
        let result: ReadonlyMap<string, string> | undefined;
        const promise = Effect.runPromise(
          recoverRetainedExecutorsEffect({
            runtimeAdapters: [adapter],
            captureDrain: { ledger, settings },
            credentialCipher: cipher,
            now: Date.now,
          }).pipe(Effect.provide(serviceLayer)),
        ).then((outcomes) => {
          result = outcomes;
          return outcomes;
        });
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(1_000));
        // The capped VM is asked first and at once; the older one alongside it.
        expect(asked.map((entry) => entry.id)).toEqual(["urgent", "older"]);
        expect(asked.every((entry) => entry.at < 1_000)).toBe(true);
        yield* Effect.promise(() => vi.advanceTimersByTimeAsync(121_000));
        yield* Effect.promise(() => promise);
        expect(result?.get("urgent")).toBe("retained");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            vi.useRealTimers();
          }),
        ),
      );
    }),
  );

  it.effect(
    "bounds a runtime's recovery request: a stalled one fails its attempt, never the sweep",
    () =>
      Effect.gen(function* () {
        vi.useFakeTimers();
        vi.setSystemTime(NOW);
        yield* Effect.gen(function* () {
          const ledger = inMemoryCaptureDrainLedger();
          const rows = retainedRows(ledger, ["stalled"]);
          const adapter: RuntimeAdapter = {
            id: "microvm",
            supports: () => ({ supported: true }),
            ...effectCalls({
              launch: async () => {
                throw new Error("unused");
              },
              stop: async () => {
                throw new Error("never saved");
              },
              inspect: async () => ({ state: "exited", exitCode: 75 }),
              recover: () => new Promise(() => undefined),
            }),

            // The agent never answers.
          };
          const { layer: serviceLayer, attempts } = layerFor(rows, {});
          let result: ReadonlyMap<string, string> | undefined;
          void Effect.runPromise(
            recoverRetainedExecutorsEffect({
              runtimeAdapters: [adapter],
              captureDrain: { ledger, settings },
              credentialCipher: cipher,
              bounds: { recoverMs: 30_000 },
              now: Date.now,
            }).pipe(Effect.provide(serviceLayer)),
          ).then((outcomes) => {
            result = outcomes;
            return outcomes;
          });
          yield* Effect.promise(() => vi.advanceTimersByTimeAsync(31_000));
          expect(result?.get("stalled")).toBe("retained");
          expect(attempts).toHaveLength(1);
          expect(attempts[0]?.error).toContain("did not answer within");
          // Its claim was released with the attempt: the next one may start.
          expect(yield* ledger.claimRecovery("stalled", 1_000)).toBeDefined();
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              vi.useRealTimers();
            }),
          ),
        );
      }),
  );

  it.effect("runs one attempt per executor at a time, whichever sweep or path asks", () =>
    Effect.gen(function* () {
      const ledger = inMemoryCaptureDrainLedger();
      const rows = retainedRows(ledger, ["run_once"]);
      let release!: () => void;
      const answered = new Promise<void>((resolve) => {
        release = resolve;
      });
      const recover = vi.fn(async () => {
        await answered;
        return { outcome: "unsupported" as const, detail: "kept" };
      });
      const adapter: RuntimeAdapter = {
        id: "microvm",
        supports: () => ({ supported: true }),
        ...effectCalls({
          launch: async () => {
            throw new Error("unused");
          },
          stop: async () => {
            throw new Error("never saved");
          },
          inspect: async () => ({ state: "exited", exitCode: 75 }),
          recover,
        }),
      };
      const { layer: serviceLayer } = layerFor(rows, {});
      const sweep = () =>
        recoverRetainedExecutorsEffect({
          runtimeAdapters: [adapter],
          captureDrain: { ledger, settings },
          credentialCipher: cipher,
        }).pipe(Effect.provide(serviceLayer));
      const first = yield* Effect.forkChild(sweep());
      yield* Effect.promise(() => vi.waitFor(() => expect(recover).toHaveBeenCalledOnce()));
      // A second sweep (another worker, the deadline path) finds it claimed and leaves it.
      expect((yield* sweep()).get("run_once")).toBe("retained");
      expect(recover).toHaveBeenCalledOnce();
      release();
      yield* Fiber.join(first);
    }),
  );
});
