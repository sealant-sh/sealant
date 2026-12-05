/**
 * Review 3 #23 against a REAL Postgres: an executor that ended on its own and was removed by the
 * exit reconciler with evidence its work was saved must not leave the sealed recovery token (or
 * its retention) behind. Gated on SEALANT_TEST_DATABASE_URL (a disposable database with the
 * migrations applied; it writes rows under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/natural-exit-token.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, vi, layer } from "@effect/vitest";
import {
  DatabaseTransaction,
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  workspaceAttempts,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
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
  DatabaseTransactionLayer,
  WorkspaceAttemptRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { effectCalls } from "../runtime/runtime-adapter.fixture.js";
import type { RuntimeAdapter } from "../runtime/runtime-adapter.js";
import { fakeCaptureDaemon } from "./capture-daemon.fixture.js";
import { captureDrainLedgerOn } from "./capture-drain-ledger.fixture.js";
import { reconcileRuntimeExitsEffect } from "./reconcile-runtime-exits.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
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
    | DatabaseTransaction
  >,
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
        WorkspaceCaptureDrainRepoLayer.layer,
        WorkspaceCaptureObservationRepoLayer.layer,
        WorkspaceCaptureDeletionRepoLayer.layer,
        WorkspaceCaptureRecoveryRepoLayer.layer,
        WorkspaceAttemptRepoLayer.layer,
        DatabaseTransactionLayer.layer,
      ),
    ),
  );

/** A trigger that refuses one run's writes to `table` while `when` holds, then is dropped. */
const refusing = <A, E, R>(
  table: "workspace_capture_drains" | "workspace_runtime_instances",
  runId: string,
  when: string,
  body: () => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const name = `refuse_${randomUUID().replaceAll("-", "")}`;
    // One statement per query: the driver prepares every query, and Postgres prepares a
    // single command.
    yield* Effect.andThen(
      db.execute(
        `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${runId}' AND ${when} THEN RAISE EXCEPTION 'injected write failure'; END IF; RETURN NEW; END $$`,
      ),
      db.execute(
        `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON ${table} FOR EACH ROW EXECUTE FUNCTION ${name}()`,
      ),
    );
    return yield* body().pipe(
      Effect.ensuring(
        Effect.andThen(
          db.execute(`DROP TRIGGER ${name} ON ${table}`),
          db.execute(`DROP FUNCTION ${name}()`),
        ).pipe(Effect.orDie),
      ),
    );
  });

describe.skipIf(DATABASE_URL === undefined)(
  "natural exit and the recovery token (Postgres)",
  () => {
    const userId = `user_exit_token_${randomUUID()}`;
    const Fixture = Layer.effectDiscard(
      Effect.gen(function* () {
        const db = yield* SealantDB;
        yield* db
          .insert(user)
          .values({ id: userId, name: "exit", email: `${userId}@example.test` });
      }),
    ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

    layer(Fixture, { excludeTestServices: true })("on the test database", (it) => {
      it.effect(
        "clears the sealed capture token when the exit reconciler removes an attested executor",
        () =>
          Effect.gen(function* () {
            const db = yield* SealantDB;
            const runId = `run_exit_token_${randomUUID()}`;
            const resourceId = `container-${runId}`;
            yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
            yield* run(
              Effect.gen(function* () {
                const instances = yield* WorkspaceRuntimeInstanceRepo;
                const drains = yield* WorkspaceCaptureDrainRepo;
                const recoveries = yield* WorkspaceCaptureRecoveryRepo;
                yield* instances.upsertRuntimeInstance({
                  runId,
                  status: "ready",
                  adapter: "docker",
                  resourceId,
                  reference: resourceId,
                  sourceKind: "capture",
                });
                yield* drains.storeCaptureToken({ runId, sealed: "sealed-capture-token" });
                yield* recoveries.markRetained({ runId, reason: "executor exited · exit 75" });
                // The control plane attested a sealed final capture of THIS executor.
                yield* drains.attestCompletion({
                  runId,
                  executorId: resourceId,
                  epoch: 3,
                  captureN: 41,
                  attestedBy: userId,
                });
              }),
            );
            const stop = vi.fn(async () => ({
              adapter: "docker" as const,
              resourceId,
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
                inspect: async () => ({ state: "exited", exitCode: 0 }),
              }),
            };

            yield* run(
              reconcileRuntimeExitsEffect({
                runtimeAdapters: [adapter],
                resourceIds: [resourceId],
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
            );

            expect(stop).toHaveBeenCalledTimes(1);
            const row = yield* run(
              Effect.gen(function* () {
                return yield* (yield* WorkspaceCaptureDrainRepo).getByRunId(runId);
              }),
            );
            expect(row).toMatchObject({
              state: "stopped",
              captureTokenSealed: null,
              retainedAt: null,
              nextRecoveryAt: null,
            });
            const due = yield* run(
              Effect.gen(function* () {
                return yield* (yield* WorkspaceCaptureRecoveryRepo).listRetainedDue({
                  limit: 1000,
                });
              }),
            );
            expect(due.map((entry) => entry.runId)).not.toContain(runId);
          }),
      );

      /**
       * Review 4 #5: an executor exits 75 with unsaved work and the one write that records its
       * retention fails. It must not also be recorded `failed` (every later sweep keys on `ready`, a
       * retained launch or a retention, so it would drop out of recovery for good): the runtime
       * stays `ready`, and the next sweep records the retention and the exit together.
       */
      describe("a failed retention or exit write (review 4 #5)", () => {
        const exitedExecutor = () =>
          Effect.gen(function* () {
            const db = yield* SealantDB;
            const runId = `run_failed_retention_${randomUUID()}`;
            const resourceId = `container-${runId}`;
            yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
            yield* run(
              Effect.gen(function* () {
                yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
                  runId,
                  status: "ready",
                  adapter: "docker",
                  resourceId,
                  reference: resourceId,
                  sourceKind: "capture",
                });
                yield* (yield* WorkspaceCaptureDrainRepo).storeCaptureToken({
                  runId,
                  sealed: "sealed-capture-token",
                });
              }),
            );
            const stop = vi.fn(async () => ({
              adapter: "docker" as const,
              resourceId,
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
                inspect: async () => ({ state: "exited", exitCode: 75 }),
              }),
            };
            const sweep = () =>
              run(
                reconcileRuntimeExitsEffect({
                  runtimeAdapters: [adapter],
                  resourceIds: [resourceId],
                  captureDrain: {
                    ledger: captureDrainLedgerOn(db, { owner: "failure-test", leaseMs: 60_000 }),
                    settings: {
                      pollIntervalMs: 5,
                      stallWindowMs: 60_000,
                      unreachableWindowMs: 60_000,
                      requestTimeoutMs: 1_000,
                    },
                  },
                }).pipe(Effect.provide(fakeCaptureDaemon(["unreachable"]).layer)),
              );
            const state = () =>
              run(
                Effect.gen(function* () {
                  const instances = yield* WorkspaceRuntimeInstanceRepo;
                  const drains = yield* WorkspaceCaptureDrainRepo;
                  const drainsWorkspaceCaptureRecovery = yield* WorkspaceCaptureRecoveryRepo;
                  return {
                    instance: yield* instances.getRuntimeInstanceByRunId(runId),
                    drain: yield* drains.getByRunId(runId),
                    due: yield* drainsWorkspaceCaptureRecovery.listRetainedDue({
                      limit: 1000,
                      runIds: [runId],
                    }),
                  };
                }),
              );
            return { runId, stop, sweep, state };
          });

        it.effect(
          "leaves the runtime ready when its retention cannot be recorded, and records both next sweep",
          () =>
            Effect.gen(function* () {
              const executor = yield* exitedExecutor();
              const first = yield* refusing(
                "workspace_capture_drains",
                executor.runId,
                "NEW.retained_at IS NOT NULL",
                executor.sweep,
              );
              expect(first).toBe(0);
              const during = yield* executor.state();
              expect(during.instance?.status).toBe("ready");
              expect(during.drain?.retainedAt ?? null).toBeNull();

              expect(yield* executor.sweep()).toBe(1);
              const after = yield* executor.state();
              expect(after.instance).toMatchObject({
                status: "failed",
                errorCode: "runtime-exited",
              });
              expect(after.drain?.retainedAt).toBeInstanceOf(Date);
              expect(after.drain?.captureTokenSealed).toBe("sealed-capture-token");
              expect(after.due.map((row) => row.runId)).toEqual([executor.runId]);
              expect(executor.stop).not.toHaveBeenCalled();
            }),
        );

        it.effect(
          "rolls the retention back with an exit write that failed: both land or neither",
          () =>
            Effect.gen(function* () {
              const executor = yield* exitedExecutor();
              yield* refusing(
                "workspace_runtime_instances",
                executor.runId,
                "NEW.status = 'failed'",
                executor.sweep,
              );
              const during = yield* executor.state();
              expect(during.instance?.status).toBe("ready");
              expect(during.drain?.retainedAt ?? null).toBeNull();

              expect(yield* executor.sweep()).toBe(1);
              const after = yield* executor.state();
              expect(after.instance?.status).toBe("failed");
              expect(after.drain?.retainedAt).toBeInstanceOf(Date);
              expect(executor.stop).not.toHaveBeenCalled();
            }),
        );

        it.effect(
          "records a retention for an ended capture executor nothing settled, whatever its status",
          () =>
            Effect.gen(function* () {
              // The state the unfixed reconciler left behind: `failed`, no retention, disk present.
              const executor = yield* exitedExecutor();
              yield* run(
                Effect.gen(function* () {
                  const instances = yield* WorkspaceRuntimeInstanceRepo;
                  const row = yield* instances.getRuntimeInstanceByRunId(executor.runId);
                  yield* instances.markExited({
                    runId: executor.runId,
                    resourceId: row?.resourceId ?? "",
                    errorMessage: "exited 75 (retention write lost)",
                  });
                }),
              );
              expect((yield* executor.state()).drain?.retainedAt ?? null).toBeNull();

              yield* executor.sweep();
              const after = yield* executor.state();
              expect(after.instance?.status).toBe("failed");
              expect(after.drain?.retainedAt).toBeInstanceOf(Date);
              expect(after.due.map((row) => row.runId)).toEqual([executor.runId]);
              expect(executor.stop).not.toHaveBeenCalled();
            }),
        );
      });
    });
  },
);
