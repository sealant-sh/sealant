/**
 * e2e 5, case 4 (RD) against a REAL Postgres: the worker launching a capture workspace was
 * SIGKILLed 3 s after `docker run` (its build job already `succeeded`, pg-boss retry limit 0), and
 * the executor — running, with the session writing into it — sat outside every sweep for good.
 * Review 3's launch ownership covers an executor the launch recorded (`onStarted`); this pins the
 * whole sequence, and the window before that record: a worker lost between creating the executor
 * and recording it. Gated on SEALANT_TEST_DATABASE_URL. It runs in a database of its own, made and
 * migrated from that one and dropped after: an unscoped sweep adopts every stranded launch in its
 * database, so on the shared one it would adopt other suites' fixtures.
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/launch-crash.db.test.ts
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { afterAll, describe, expect, vi, layer } from "@effect/vitest";
import {
  type DB,
  LAUNCH_LOST_ERROR_CODE,
  LAUNCH_RETAINED_ERROR_CODE,
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  workspaceAttempts,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { runMigrations } from "@sealant/db/migrate";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { Effect, Layer, Redacted } from "effect";

import { executorIsRetained, resolveWorkspaceStatus } from "../api/workspace.js";
import type { RuntimeLaunchIdentity } from "../runtime/launch-retention.js";
import { effectCalls } from "../runtime/runtime-adapter.fixture.js";
import type { RuntimeAdapter } from "../runtime/runtime-adapter.js";
import { SealantRuntime } from "../sealantd/runtime/service.js";
import { adoptStrandedLaunchesEffect } from "./adopt-stranded-launches.js";
import { fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import { captureDrainLedgerOn } from "./capture-drain-ledger.fixture.js";
import { processWorkspaceStopEffect } from "./process-workspace-stop.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const migrationsFolder = join(
  dirname(createRequire(import.meta.url).resolve("@sealant/db/migrate")),
  "..",
  "drizzle",
);

const SETTINGS = {
  pollIntervalMs: 5,
  stallWindowMs: 60_000,
  unreachableWindowMs: 60_000,
  requestTimeoutMs: 1_000,
};

/** A runtime that knows this test's runs only, so a sweep that asks it never finds another's. */
const adapterFor = (
  mine: ReadonlySet<string>,
  located: ReadonlyMap<string, RuntimeLaunchIdentity>,
): RuntimeAdapter => ({
  id: "docker",
  supports: () => ({ supported: true }),
  ...effectCalls({
    launch: async () => {
      throw new Error("unused");
    },
    stop: vi.fn(async ({ resourceId }: { resourceId: string }) => ({
      adapter: "docker" as const,
      resourceId,
      outcome: "stopped" as const,
    })),
    inspect: async () => ({ state: "running" }),
    locate: async ({ runId }) => {
      if (!mine.has(runId)) {
        throw new Error("not this test's run");
      }
      return located.get(runId);
    },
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
    WorkspaceRepoLayer.layer,
    ConnectedAccountRepoLayer.layer,
    ConnectedAccountSyncRepoLayer.layer,
    ConnectedAccountBindingRepoLayer.layer,
  );

describe.skipIf(DATABASE_URL === undefined)("a worker lost mid-launch (Postgres)", () => {
  const databaseName = `sealant_launch_crash_${randomUUID().replaceAll("-", "")}`;
  const admin = new URL(DATABASE_URL ?? "postgresql://unused");
  const own = new URL(admin);
  own.pathname = `/${databaseName}`;
  let adminDb: DB;
  const userId = `user_launch_crash_${randomUUID()}`;

  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof repos>> | SealantRuntime>,
    daemon?: Layer.Layer<SealantRuntime>,
  ) =>
    effect.pipe(
      Effect.provide(Layer.mergeAll(repos(), daemon ?? fakeCaptureDaemon(["unreachable"]).layer)),
    );

  const newRun = () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const runId = `run_launch_crash_${randomUUID()}`;
      yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
      return runId;
    });

  /** The launch's first write, as the launching worker makes it (before `docker run`). */
  const firstLaunchWrite = (runId: string, owner: string, leaseMs: number) =>
    run(
      Effect.gen(function* () {
        yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
          runId,
          status: "pending",
          sourceKind: "capture",
          launchOwner: owner,
          launchLeaseMs: leaseMs,
          daemonRecoveryBoot: true,
        });
      }),
    );

  const rowOf = (runId: string) =>
    run(
      Effect.gen(function* () {
        return yield* (yield* WorkspaceRuntimeInstanceRepo).getRuntimeInstanceByRunId(runId);
      }),
    );
  const Fixture = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const db = yield* SealantDB;
        adminDb = yield* Effect.promise(() => databases.open(admin.toString()));
        yield* adminDb.execute(`CREATE DATABASE "${databaseName}"`);
        yield* Effect.promise(() =>
          runMigrations({ databaseUrl: own.toString(), migrationsFolder, log: () => {} }),
        );
        yield* db
          .insert(user)
          .values({ id: userId, name: "crash", email: `${userId}@example.test` });
      }),
      () =>
        Effect.gen(function* () {
          yield* adminDb.execute(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
        }).pipe(Effect.orDie),
    ),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(own.toString()))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "a launch that recorded its executor: retained once its worker is gone, then drained and stopped",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const runId = yield* newRun();
          const resourceId = `container-${runId}`;
          // The worker's writes: its first row, then `onStarted` right after `docker run`. Then the
          // worker is SIGKILLed: no renewal, no terminal write, and its build job already succeeded.
          yield* firstLaunchWrite(runId, "worker-a", 200);
          yield* run(
            Effect.gen(function* () {
              yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
                runId,
                status: "pending",
                fenceLaunchOwner: "worker-a",
                launchLeaseMs: 200,
                adapter: "docker",
                resourceId,
                reference: `sealant-${runId}`,
                sourceKind: "capture",
              });
            }),
          );
          const adapter = adapterFor(new Set([runId]), new Map());

          // The restarted worker's boot sweep, inside the dead worker's lease: nothing is taken over.
          const early = yield* run(
            adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter], resourceIds: [resourceId] }),
          );
          expect(early).toEqual([]);
          expect(yield* rowOf(runId)).toMatchObject({ status: "pending", launchOwner: "worker-a" });

          // Past it, the executor is adopted as a retained launch — and reads `retained`, never dead.
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 400)));
          const adopted = yield* run(
            adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter], resourceIds: [resourceId] }),
          );
          expect(adopted).toEqual([runId]);
          const row = yield* rowOf(runId);
          expect(row).toMatchObject({ status: "failed", errorCode: LAUNCH_RETAINED_ERROR_CODE });
          expect(
            resolveWorkspaceStatus({
              attempt: { status: "failed" },
              ...(row === undefined ? {} : { runtimeInstance: row }),
              retained: executorIsRetained({ runtimeInstance: row }),
            }),
          ).toBe("retained");

          // The retained-launch sweep drains it (FINAL flush, confirmed complete) and only then stops it.
          const daemon = fakeCaptureDaemon([savedStatus()]);
          const outcome = yield* run(
            processWorkspaceStopEffect({
              runId,
              stopReason: "failed",
              runtimeAdapters: [adapter],
              captureDrain: {
                ledger: captureDrainLedgerOn(db, { owner: "db-test", leaseMs: 60_000 }),
                settings: SETTINGS,
                budgetMs: 1_000,
                label: "retained launch",
              },
            }),
            daemon.layer,
          );
          expect(outcome).toBe("stopped");
          expect(daemon.flushRequests).toContainEqual(expect.objectContaining({ kind: "final" }));
          // oxlint-disable-next-line typescript/unbound-method -- a vi.fn stub, read to assert on its calls; nothing binds this.
          expect(adapter.stop).toHaveBeenCalledTimes(1);
          expect(yield* rowOf(runId)).toMatchObject({ status: "stopped" });
        }),
    );

    it.effect("finds an executor its lost worker created but never recorded, and adopts it", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        // Killed between `docker run` and `onStarted`: the row names no executor.
        yield* firstLaunchWrite(runId, "worker-b", 0);
        const identity: RuntimeLaunchIdentity = {
          adapter: "docker",
          resourceId: `container-${runId}`,
          reference: `sealant-${runId}`,
        };
        const adapter = adapterFor(new Set([runId]), new Map([[runId, identity]]));

        const adopted = yield* run(adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter] }));

        expect(adopted).toContain(runId);
        expect(yield* rowOf(runId)).toMatchObject({
          status: "failed",
          errorCode: LAUNCH_RETAINED_ERROR_CODE,
          adapter: "docker",
          resourceId: `container-${runId}`,
          reference: `sealant-${runId}`,
          launchOwner: null,
        });
      }),
    );

    it.effect("ends a lost launch no runtime knows an executor of, only after the grace", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        yield* firstLaunchWrite(runId, "worker-c", 0);
        const adapter = adapterFor(new Set([runId]), new Map());

        // Within the grace a creation still in flight may yet land: left alone.
        yield* run(
          adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter], lostLaunchGraceMs: 60_000 }),
        );
        expect(yield* rowOf(runId)).toMatchObject({ status: "pending" });

        // A runtime that cannot look (no `locate`) never lets it be called lost.
        // oxlint-disable-next-line typescript/unbound-method -- drops the stub's locate to make a runtime that cannot look; its other members are vi.fn stubs that never use this.
        const { locate: _cannotLook, ...withoutLocate } = adapter;
        const blind: RuntimeAdapter = { ...withoutLocate, id: "k8s" };
        yield* run(
          adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter, blind], lostLaunchGraceMs: 0 }),
        );
        expect(yield* rowOf(runId)).toMatchObject({ status: "pending" });

        yield* run(
          adoptStrandedLaunchesEffect({ runtimeAdapters: [adapter], lostLaunchGraceMs: 0 }),
        );
        expect(yield* rowOf(runId)).toMatchObject({
          status: "failed",
          errorCode: LAUNCH_LOST_ERROR_CODE,
          launchOwner: null,
        });
        const attempt = yield* run(
          Effect.gen(function* () {
            return yield* (yield* WorkspaceAttemptRepo).getAttemptById(runId);
          }),
        );
        expect(attempt?.status).toBe("failed");
        // Nothing of it is retained: there is no executor to keep.
        const drain = yield* run(
          Effect.gen(function* () {
            return yield* (yield* WorkspaceCaptureDrainRepo).getByRunId(runId);
          }),
        );
        expect(drain?.retainedAt ?? null).toBeNull();
      }),
    );
  });
});
