/**
 * Review 3 #6 against a REAL Postgres: a launch whose worker died after its capture executor
 * started. Gated on SEALANT_TEST_DATABASE_URL (a disposable database with the migrations
 * applied; it writes rows under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/stranded-launch.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  LAUNCH_OWNERSHIP_LOST_MESSAGE,
  LAUNCH_RETAINED_ERROR_CODE,
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  workspaceAttempts,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
  workspaceRuntimeInstances,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceCaptureRecoveryRepo,
  WorkspaceCaptureObservationRepo,
  WorkspaceCaptureDeletionRepo,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  WorkspaceAttemptRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { effectCalls } from "../runtime/runtime-adapter.fixture.js";
import type { RuntimeAdapter, RuntimeAdapterInspectResult } from "../runtime/runtime-adapter.js";
import { adoptStrandedLaunchesEffect } from "./adopt-stranded-launches.js";
import { fakeCaptureDaemon } from "./capture-daemon.fixture.js";
import { captureDrainLedgerOn } from "./capture-drain-ledger.fixture.js";
import { reconcileRuntimeExitsEffect } from "./reconcile-runtime-exits.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const adapterReporting = (states: Record<string, RuntimeAdapterInspectResult>): RuntimeAdapter => ({
  id: "docker",
  supports: () => ({ supported: true }),
  ...effectCalls({
    launch: async () => {
      throw new Error("unused");
    },
    stop: async () => {
      throw new Error("a stranded capture executor must never be removed by this sweep");
    },
    inspect: async ({ resourceId }) => states[resourceId] ?? { state: "running" },
  }),
});
const repos = () =>
  Layer.mergeAll(
    WorkspaceRuntimeInstanceRepoLayer.layer,
    WorkspaceRuntimeLaunchRepoLayer.layer,
    WorkspaceRuntimeRemainsRepoLayer.layer,
    WorkspaceCaptureDrainRepoLayer.layer,
    WorkspaceCaptureObservationRepoLayer.layer,
    WorkspaceCaptureDeletionRepoLayer.layer,
    WorkspaceCaptureRecoveryRepoLayer.layer,
    WorkspaceAttemptRepoLayer.layer,
  );

describe.skipIf(DATABASE_URL === undefined)("stranded launches (Postgres)", () => {
  const userId = `user_stranded_${randomUUID()}`;

  const newRun = () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const runId = `run_stranded_${randomUUID()}`;
      yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
      return runId;
    });

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      | WorkspaceRuntimeInstanceRepo
      | WorkspaceRuntimeLaunchRepo
      | WorkspaceRuntimeRemainsRepo
      | WorkspaceCaptureDrainRepo
      | WorkspaceCaptureObservationRepo
      | WorkspaceCaptureDeletionRepo
      | WorkspaceCaptureRecoveryRepo
      | WorkspaceAttemptRepo
    >,
  ) => effect.pipe(Effect.provide(repos()));

  /** A launch's first row and its identity, written the way the launching worker writes them. */
  const startLaunch = (input: {
    readonly runId: string;
    readonly owner: string;
    readonly leaseMs: number;
    readonly resourceId: string;
    readonly deadline: Date;
  }) =>
    run(
      Effect.gen(function* () {
        const instances = yield* WorkspaceRuntimeInstanceRepo;
        yield* instances.upsertRuntimeInstance({
          runId: input.runId,
          status: "pending",
          sourceKind: "capture",
          launchOwner: input.owner,
          launchLeaseMs: input.leaseMs,
        });
        yield* instances.upsertRuntimeInstance({
          runId: input.runId,
          status: "pending",
          fenceLaunchOwner: input.owner,
          launchLeaseMs: input.leaseMs,
          adapter: "docker",
          resourceId: input.resourceId,
          reference: input.resourceId,
          runtimeDeadlineAt: input.deadline,
          sourceKind: "capture",
        });
      }),
    );

  // Scoped to this test's executors: the database is shared with the other suites, which run
  // at the same time, and an unscoped sweep would adopt (or settle) their rows under them.
  const reconcile = (adapter: RuntimeAdapter, resourceIds: readonly string[]) =>
    Effect.flatMap(SealantDB, (db) =>
      run(
        reconcileRuntimeExitsEffect({
          runtimeAdapters: [adapter],
          resourceIds,
          captureDrain: {
            ledger: captureDrainLedgerOn(db, { owner: "db-test", leaseMs: 60_000 }),
            settings: {
              pollIntervalMs: 5,
              stallWindowMs: 60_000,
              unreachableWindowMs: 60_000,
              requestTimeoutMs: 1_000,
            },
          },
        }).pipe(Effect.provide(fakeCaptureDaemon(["unreachable"]).layer)),
      ),
    );
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db
        .insert(user)
        .values({ id: userId, name: "stranded", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "adopts a started executor whose launching worker is gone, and every sweep sees it",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const overdue = new Date(Date.now() + 60_000);
          const lost = yield* newRun();
          const ended = yield* newRun();
          const live = yield* newRun();
          const legacy = yield* newRun();
          // Two launches whose workers died (ownership lapsed at once), one still owned and renewed.
          yield* startLaunch({
            runId: lost,
            owner: "dead-1",
            leaseMs: 0,
            resourceId: `c-${lost}`,
            deadline: overdue,
          });
          yield* startLaunch({
            runId: ended,
            owner: "dead-2",
            leaseMs: 0,
            resourceId: `c-${ended}`,
            deadline: overdue,
          });
          yield* startLaunch({
            runId: live,
            owner: "alive",
            leaseMs: 60_000,
            resourceId: `c-${live}`,
            deadline: overdue,
          });
          // A row a worker wrote before launch ownership existed: no owner.
          yield* db.insert(workspaceRuntimeInstances).values({
            runId: legacy,
            status: "pending",
            adapter: "docker",
            resourceId: `c-${legacy}`,
            reference: `c-${legacy}`,
            sourceKind: "capture",
            runtimeDeadlineAt: overdue,
          });
          // Within its grace an ownerless row is left alone; past it, it is adopted like the others.
          const withinGrace = yield* run(
            adoptStrandedLaunchesEffect({ runtimeAdapters: [], resourceIds: [`c-${legacy}`] }),
          );
          expect(withinGrace).toEqual([]);
          const pastGrace = yield* run(
            adoptStrandedLaunchesEffect({
              runtimeAdapters: [],
              resourceIds: [`c-${legacy}`],
              unownedGraceMs: 0,
            }),
          );
          expect(pastGrace).toEqual([legacy]);

          yield* reconcile(
            adapterReporting({ [`c-${ended}`]: { state: "exited", exitCode: 75 } }),
            [lost, ended, live, legacy].map((id) => `c-${id}`),
          );

          const state = yield* run(
            Effect.gen(function* () {
              const instances = yield* WorkspaceRuntimeInstanceRepo;
              const launches = yield* WorkspaceRuntimeLaunchRepo;
              const remains = yield* WorkspaceRuntimeRemainsRepo;
              const drains = yield* WorkspaceCaptureRecoveryRepo;
              return {
                rows: yield* instances.listRuntimeInstancesByRunIds([lost, ended, live, legacy]),
                retainedLaunches: (yield* launches.listRetainedLaunches()).map((row) => row.runId),
                candidates: (yield* remains.listPreservationCandidates()).map((row) => row.runId),
                recoveryDue: (yield* drains.listRetainedDue({ limit: 1000 })).map(
                  (row) => row.runId,
                ),
              };
            }),
          );
          for (const runId of [lost, ended, legacy]) {
            expect(state.rows.get(runId)).toMatchObject({
              status: "failed",
              errorCode: LAUNCH_RETAINED_ERROR_CODE,
              resourceId: `c-${runId}`,
              launchOwner: null,
              finishedAt: null,
            });
            // The retained-launch sweep drains and stops it; the deadline sweep drives it.
            expect(state.retainedLaunches).toContain(runId);
            expect(state.candidates).toContain(runId);
          }
          // The executor that already ended is retained at once: recovery restarts it.
          expect(state.recoveryDue).toContain(ended);
          expect(state.recoveryDue).not.toContain(lost);
          // The launch whose worker still renews it is its worker's, and the deadline sweep watches it.
          expect(state.rows.get(live)).toMatchObject({ status: "pending", launchOwner: "alive" });
          expect(state.candidates).toContain(live);
        }),
    );

    it.effect("refuses the lost worker's late writes once its launch was adopted", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        yield* startLaunch({
          runId,
          owner: "stalled",
          leaseMs: 0,
          resourceId: `c-${runId}`,
          deadline: new Date(Date.now() + 3_600_000),
        });
        yield* reconcile(adapterReporting({}), [`c-${runId}`]);

        const late = yield* run(
          Effect.gen(function* () {
            const instances = yield* WorkspaceRuntimeInstanceRepo;
            const instancesWorkspaceRuntimeLaunch = yield* WorkspaceRuntimeLaunchRepo;
            const renewed = yield* instancesWorkspaceRuntimeLaunch.renewLaunchLease({
              runId,
              owner: "stalled",
              leaseMs: 60_000,
            });
            const ready = yield* instances
              .upsertRuntimeInstance({
                runId,
                status: "ready",
                fenceLaunchOwner: "stalled",
                releaseLaunch: true,
                adapter: "docker",
                resourceId: `c-${runId}`,
                reference: `c-${runId}`,
              })
              .pipe(Effect.flip);
            return { renewed, ready, row: yield* instances.getRuntimeInstanceByRunId(runId) };
          }),
        );
        expect(late.renewed).toBe(false);
        expect(late.ready.message).toBe(LAUNCH_OWNERSHIP_LOST_MESSAGE);
        expect(late.row).toMatchObject({ status: "failed", errorCode: LAUNCH_RETAINED_ERROR_CODE });
      }),
    );

    it.effect(
      "preempts a launch whose worker still holds its lease, and fences that worker (review 4 #6)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          yield* startLaunch({
            runId,
            owner: "live-worker",
            leaseMs: 10 * 60_000,
            resourceId: `c-${runId}`,
            deadline: new Date(Date.now() + 60_000),
          });
          const outcome = yield* run(
            Effect.gen(function* () {
              const instances = yield* WorkspaceRuntimeInstanceRepo;
              const instancesWorkspaceRuntimeLaunch = yield* WorkspaceRuntimeLaunchRepo;
              const preempted = yield* instancesWorkspaceRuntimeLaunch.preemptLaunch({
                runId,
                errorMessage: "preservation start reached",
              });
              const again = yield* instancesWorkspaceRuntimeLaunch.preemptLaunch({
                runId,
                errorMessage: "twice",
              });
              const renewed = yield* instancesWorkspaceRuntimeLaunch.renewLaunchLease({
                runId,
                owner: "live-worker",
                leaseMs: 60_000,
              });
              const ready = yield* instances
                .upsertRuntimeInstance({
                  runId,
                  status: "ready",
                  fenceLaunchOwner: "live-worker",
                  releaseLaunch: true,
                  adapter: "docker",
                  resourceId: `c-${runId}`,
                  reference: `c-${runId}`,
                })
                .pipe(Effect.flip);
              return {
                preempted,
                again,
                renewed,
                ready,
                row: yield* instances.getRuntimeInstanceByRunId(runId),
              };
            }),
          );
          expect(outcome.preempted).toMatchObject({
            status: "failed",
            errorCode: LAUNCH_RETAINED_ERROR_CODE,
            launchOwner: null,
            resourceId: `c-${runId}`,
          });
          expect(outcome.again).toBeUndefined();
          expect(outcome.renewed).toBe(false);
          expect(outcome.ready.message).toBe(LAUNCH_OWNERSHIP_LOST_MESSAGE);
          expect(outcome.row).toMatchObject({
            status: "failed",
            errorCode: LAUNCH_RETAINED_ERROR_CODE,
          });
        }),
    );
  });
});
