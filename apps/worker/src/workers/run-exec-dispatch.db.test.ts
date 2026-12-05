/**
 * A dispatched run in the worker against a real, migrated Postgres, on the test clock: a worker
 * that starts a run and vanishes leaves it to the stranded-run reaper, which fails it once the
 * lease lapses, never starts it again and frees the owner's active-run budget; a healthy run that
 * outlives its lease many times over renews it and is never reaped. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the
 * end).
 *
 * The test clock starts at the epoch, so the claims here lapse in 1970: no other suite's reaper,
 * on a real clock, reads them as lapsed before this one does.
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import {
  RunExecDispatchRepo,
  RunRepo,
  RunExecDispatchRepoLayer,
  RunRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { runExecDispatchOf } from "@sealant/workspaces";
import { Deferred, Duration, Effect, Fiber, Layer, Redacted, Ref } from "effect";
import { TestClock } from "effect/testing";

import { runDispatchedRun } from "./process-run-exec-job.js";
import { reapStrandedRunsEffect, WORKER_LOST_MESSAGE } from "./reap-stranded-runs.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.mergeAll(RunRepoLayer.layer, RunExecDispatchRepoLayer.layer).pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

const LEASE = Duration.minutes(2);
const REAPER_EVERY = Duration.seconds(30);

/** Real I/O started by a fiber the test clock woke: given time to land before the next step. */
const settleIo = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 100)));

/** The test clock moved one reaper interval, and one reaper pass run, as the sweep runs them. */
const reaperTick = Effect.gen(function* () {
  yield* TestClock.adjust(REAPER_EVERY);
  yield* settleIo;
  yield* reapStrandedRunsEffect({ wake: () => Effect.void });
});

/** A fresh owner, workspace and queued run with its dispatch, removed with the owner at the end. */
const seedDispatchedRun = Effect.gen(function* () {
  const pg = yield* PgClient.PgClient;
  const id = randomUUID();
  const owner = `user_${id}`;
  const workspaceId = `ws_${id}`;
  const runId = `run_${id}`;
  yield* Effect.addFinalizer(() => pg`DELETE FROM "user" WHERE id = ${owner}`.pipe(Effect.ignore));
  yield* pg`INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at)
    VALUES (${owner}, 'reaper', ${`${owner}@example.test`}, false, now(), now())`;
  yield* pg`INSERT INTO workspaces (id, owner_user_id, created_at, updated_at)
    VALUES (${workspaceId}, ${owner}, now(), now())`;
  const command = { executable: "agent", args: ["--long"] };
  yield* (yield* RunRepo).createRun({
    id: runId,
    workspaceId,
    ownerUserId: owner,
    harnessId: "custom",
    command,
    dispatch: runExecDispatchOf({ runId, command }),
  });
  return { owner, runId };
});

const statusOf = (runId: string) => Effect.flatMap(RunRepo, (repo) => repo.getRunById(runId));

/** What the owner's active-run budget counts (`requireActiveRunRoom`). */
const activeRuns = (owner: string) =>
  Effect.flatMap(RunRepo, (repo) =>
    repo.listRuns({ ownerUserId: owner, statuses: ["queued", "running"] }),
  );

describe.skipIf(DATABASE_URL === undefined)("a dispatched run in the worker (Postgres)", () => {
  it.effect("whose worker vanishes mid-run is failed by the reaper, never started again", () =>
    Effect.gen(function* () {
      const { owner, runId } = yield* seedDispatchedRun;
      const started = yield* Ref.make(0);
      const running = yield* Deferred.make<void>();
      const options = { runId, workerId: "worker-a", lease: LEASE };
      // The command starts and never returns; the worker is then lost.
      const execute = () =>
        Ref.update(started, (n) => n + 1).pipe(
          Effect.andThen(Deferred.succeed(running, undefined)),
          Effect.andThen(Effect.never),
        );

      const worker = yield* Effect.forkChild(runDispatchedRun(options, execute));
      yield* Deferred.await(running);
      expect((yield* statusOf(runId))?.status).toBe("running");
      yield* reapStrandedRunsEffect({ wake: () => Effect.void });
      expect((yield* statusOf(runId))?.status).toBe("running");

      // The worker vanishes: its fiber, heartbeat and all, ends here without settling the run, as
      // a killed process would (the dispatch stays claimed).
      yield* Fiber.interrupt(worker);
      expect((yield* activeRuns(owner)).map((run) => run.id)).toEqual([runId]);

      // Within its lease the run is left alone; past it the reaper fails it.
      for (let tick = 0; tick < 3; tick += 1) yield* reaperTick;
      expect((yield* statusOf(runId))?.status).toBe("running");
      yield* reaperTick;
      yield* reaperTick;
      const settled = yield* statusOf(runId);
      expect(settled).toMatchObject({ status: "failed", errorMessage: WORKER_LOST_MESSAGE });
      expect(settled?.finishedAt).toBeInstanceOf(Date);
      // The owner's budget is free again.
      expect(yield* activeRuns(owner)).toEqual([]);

      // A wake-up redelivered now finds nothing to start: the command ran once.
      yield* runDispatchedRun({ ...options, workerId: "worker-b" }, execute);
      expect(yield* Ref.get(started)).toBe(1);
      expect((yield* statusOf(runId))?.status).toBe("failed");
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.effect("that runs ten times its lease renews it, and is never reaped", () =>
    Effect.gen(function* () {
      const { runId } = yield* seedDispatchedRun;
      const done = yield* Deferred.make<void>();
      const running = yield* Deferred.make<void>();
      const worker = yield* Effect.forkChild(
        runDispatchedRun({ runId, workerId: "worker-a", lease: LEASE }, () =>
          // A twenty-minute command that completes its run when it ends.
          Deferred.succeed(running, undefined).pipe(
            Effect.andThen(Deferred.await(done)),
            Effect.andThen(
              Effect.flatMap(RunRepo, (repo) => repo.markRunCompleted({ id: runId, exitCode: 0 })),
            ),
          ),
        ),
      );
      yield* Deferred.await(running);

      // Twenty minutes, one reaper pass every thirty seconds.
      for (let tick = 0; tick < 40; tick += 1) {
        yield* reaperTick;
        expect((yield* statusOf(runId))?.status).toBe("running");
      }
      yield* Deferred.succeed(done, undefined);
      yield* Fiber.join(worker);
      expect((yield* statusOf(runId))?.status).toBe("completed");
      // Its dispatch is gone once the run settled: nothing for the reaper, however late.
      const lapsed = yield* (yield* RunExecDispatchRepo).listLapsed({
        now: new Date("3000-01-01T00:00:00.000Z"),
        limit: 10_000,
      });
      expect(lapsed.map((row) => row.runId)).not.toContain(runId);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
