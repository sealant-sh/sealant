/**
 * A run's dispatch against a real, migrated Postgres: it commits with its run or neither does; the
 * claim that starts the run clears the stored command and is made once; a claim's lease lapses
 * only when it is not renewed, and then the run is failed, never started again, and no longer
 * counts as active; a dispatch nobody took past its deadline fails its run. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the
 * end).
 *
 * Every time here is in 2100, so no other suite's reaper (which reads its own clock) ever sees
 * these claims as lapsed.
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted, Result } from "effect";

import { SealantDB } from "../client/service.js";
import * as SealantDBLayer from "../client/layer.js";
import { user } from "../schema/auth.js";
import { runExecDispatches, runs, workspaces } from "../schema/control-plane.js";
import { RunExecDispatchRepo } from "./run-exec-dispatches/service.js";
import * as RunExecDispatchRepoLayer from "./run-exec-dispatches/layer.js";
import { RunRepo } from "./runs/service.js";
import * as RunRepoLayer from "./runs/layer.js";
import { DatabaseTransaction } from "./transaction/service.js";
import * as DatabaseTransactionLayer from "./transaction/layer.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = Layer.mergeAll(
  RunRepoLayer.layer,
  RunExecDispatchRepoLayer.layer,
  DatabaseTransactionLayer.layer,
).pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

const T0 = Date.parse("2100-01-01T00:00:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs);
const LEASE = 60_000;
const KINDS = ["workspace.run-exec.requested"];
const SECRET_ARG = "--token=ghp_never_kept";

/** A fresh owner and workspace, removed with the owner when the test ends. */
const seedOwner = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  const workspaceId = `ws_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db.insert(user).values({ id: owner, name: "dispatch", email: `${owner}@example.test` });
  yield* db.insert(workspaces).values({ id: workspaceId, ownerUserId: owner });
  return { owner, workspaceId };
});

const runInput = (owner: string, workspaceId: string) => {
  const id = `run_${randomUUID()}`;
  return {
    id,
    workspaceId,
    ownerUserId: owner,
    harnessId: "custom",
    command: { executable: "agent", args: [SECRET_ARG] },
    dispatch: {
      kind: "workspace.run-exec.requested",
      payload: {
        kind: "workspace.run-exec.requested",
        runId: id,
        command: { executable: "agent", args: [SECRET_ARG] },
      },
    },
  };
};

const rowsOf = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const [run] = yield* db.select().from(runs).where(eq(runs.id, runId));
    const [dispatch] = yield* db
      .select()
      .from(runExecDispatches)
      .where(eq(runExecDispatches.runId, runId));
    return { run, dispatch };
  });

/** What the owner's active-run budget counts (`requireActiveRunRoom`). */
const activeRuns = (owner: string) =>
  Effect.flatMap(RunRepo, (repo) =>
    repo.listRuns({ ownerUserId: owner, statuses: ["queued", "running"] }),
  );

describe.skipIf(DATABASE_URL === undefined)("run-exec dispatches (Postgres)", () => {
  it.live("commit with their run, or neither does", () =>
    Effect.gen(function* () {
      const repo = yield* RunRepo;
      const { owner, workspaceId } = yield* seedOwner;

      const made = runInput(owner, workspaceId);
      yield* repo.createRun(made);
      const both = yield* rowsOf(made.id);
      expect(both.run?.status).toBe("queued");
      // The run keeps no argument; its dispatch holds them until a worker claims it.
      expect(both.run?.command?.args).toEqual([]);
      expect(JSON.stringify(both.dispatch?.payload)).toContain(SECRET_ARG);

      // A failure after the create, in the same transaction, leaves neither.
      const rolledBack = runInput(owner, workspaceId);
      const failed = yield* (yield* DatabaseTransaction)
        .run(
          Effect.andThen(
            repo.createRun(rolledBack),
            Effect.fail(new Error("the request died after the insert")),
          ),
        )
        .pipe(Effect.result);
      expect(Result.isFailure(failed)).toBe(true);
      expect(yield* rowsOf(rolledBack.id)).toEqual({ run: undefined, dispatch: undefined });

      // A dispatch that cannot be written (its kind is null) takes its run with it.
      const broken = runInput(owner, workspaceId);
      const brokenCreate = yield* repo
        .createRun({
          ...broken,
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a write the column refuses, to fail the dispatch's insert.
          dispatch: { ...broken.dispatch, kind: null as unknown as string },
        })
        .pipe(Effect.result);
      expect(Result.isFailure(brokenCreate)).toBe(true);
      expect(yield* rowsOf(broken.id)).toEqual({ run: undefined, dispatch: undefined });

      // A keyed create's replay writes no second dispatch.
      const keyed = runInput(owner, workspaceId);
      const first = yield* repo.createRunOnce({ ...keyed, idempotencyKey: "key_1" });
      const again = yield* repo.createRunOnce({
        ...runInput(owner, workspaceId),
        idempotencyKey: "key_1",
      });
      expect(first.replayed).toBe(false);
      expect(again).toMatchObject({ replayed: true, run: { id: keyed.id } });
      const db = yield* SealantDB;
      const dispatchesOfOwner = yield* db
        .select({ runId: runExecDispatches.runId })
        .from(runExecDispatches)
        .innerJoin(runs, eq(runs.id, runExecDispatches.runId))
        .where(eq(runs.ownerUserId, owner));
      expect(dispatchesOfOwner.map((row) => row.runId).toSorted()).toEqual(
        [made.id, keyed.id].toSorted(),
      );
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("are claimed once, the claim starting the run and clearing the arguments", () =>
    Effect.gen(function* () {
      const repo = yield* RunRepo;
      const dispatches = yield* RunExecDispatchRepo;
      const { owner, workspaceId } = yield* seedOwner;
      const made = runInput(owner, workspaceId);
      yield* repo.createRun(made);

      // A worker that reads no such kind leaves it for one that does.
      const foreign = yield* dispatches.claim({
        runId: made.id,
        claimedBy: "old-worker",
        kinds: ["workspace.run-exec.something-newer"],
        now: at(0),
        leaseDurationMs: LEASE,
      });
      expect(foreign.outcome).toBe("not-pending");

      const claim = yield* dispatches.claim({
        runId: made.id,
        claimedBy: "worker-a",
        kinds: KINDS,
        now: at(0),
        leaseDurationMs: LEASE,
      });
      expect(claim).toMatchObject({ outcome: "claimed", run: { status: "running" } });
      expect(JSON.stringify(claim.outcome === "claimed" ? claim.payload : null)).toContain(
        SECRET_ARG,
      );
      const stored = yield* rowsOf(made.id);
      expect(stored.dispatch).toMatchObject({ claimedBy: "worker-a", payload: null });
      expect(JSON.stringify(stored)).not.toContain(SECRET_ARG);

      const second = yield* dispatches.claim({
        runId: made.id,
        claimedBy: "worker-b",
        kinds: KINDS,
        now: at(1),
        leaseDurationMs: LEASE,
      });
      expect(second.outcome).toBe("not-pending");

      // Until the run settles its dispatch stays, so a lost worker's run is still found.
      expect(yield* dispatches.finish({ runId: made.id, claimedBy: "worker-a" })).toBe(false);
      yield* repo.markRunCompleted({ id: made.id, exitCode: 0 });
      expect(yield* dispatches.finish({ runId: made.id, claimedBy: "worker-b" })).toBe(false);
      expect(yield* dispatches.finish({ runId: made.id, claimedBy: "worker-a" })).toBe(true);
      expect((yield* rowsOf(made.id)).dispatch).toBeUndefined();

      // A run failed before any worker took it drops its dispatch at the claim, and never starts.
      const cancelled = runInput(owner, workspaceId);
      yield* repo.createRun(cancelled);
      yield* repo.markRunFailed({ id: cancelled.id, errorMessage: "stopped by its owner" });
      const late = yield* dispatches.claim({
        runId: cancelled.id,
        claimedBy: "worker-a",
        kinds: KINDS,
        now: at(2),
        leaseDurationMs: LEASE,
      });
      expect(late).toMatchObject({ outcome: "run-not-queued", run: { status: "failed" } });
      expect((yield* rowsOf(cancelled.id)).dispatch).toBeUndefined();
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("fail the run of a lapsed claim, never start it again, and free its budget", () =>
    Effect.gen(function* () {
      const repo = yield* RunRepo;
      const dispatches = yield* RunExecDispatchRepo;
      const { owner, workspaceId } = yield* seedOwner;
      const made = runInput(owner, workspaceId);
      yield* repo.createRun(made);
      yield* dispatches.claim({
        runId: made.id,
        claimedBy: "worker-a",
        kinds: KINDS,
        now: at(0),
        leaseDurationMs: LEASE,
      });
      const lapsedNow = (now: Date) =>
        Effect.map(dispatches.listLapsed({ now, limit: 1000 }), (rows) =>
          rows.some((row) => row.runId === made.id),
        );

      // Renewed in time, the claim does not lapse: a settle that read it as lapsed changes nothing.
      expect(yield* lapsedNow(at(LEASE - 1))).toBe(false);
      expect(
        yield* dispatches.renewLease({
          runId: made.id,
          claimedBy: "worker-a",
          now: at(LEASE - 1),
          leaseDurationMs: LEASE,
        }),
      ).toBe(true);
      expect(yield* lapsedNow(at(LEASE + 1))).toBe(false);
      const early = yield* dispatches.settleLapsed({
        runId: made.id,
        claimedBy: "worker-a",
        now: at(LEASE + 1),
        errorMessage: "lost",
      });
      expect(early.outcome).toBe("not-lapsed");
      expect((yield* rowsOf(made.id)).run?.status).toBe("running");

      // The worker vanishes: no renewal after LEASE - 1.
      const lapse = at(2 * LEASE);
      expect(yield* lapsedNow(lapse)).toBe(true);
      const settled = yield* dispatches.settleLapsed({
        runId: made.id,
        claimedBy: "worker-a",
        now: lapse,
        errorMessage: "its worker was lost",
      });
      expect(settled).toMatchObject({
        outcome: "settled",
        run: { status: "failed", errorMessage: "its worker was lost", finishedAt: lapse },
      });
      expect((yield* rowsOf(made.id)).dispatch).toBeUndefined();
      expect(yield* activeRuns(owner)).toEqual([]);

      // Nothing starts it again; the gone worker's renewal finds no claim.
      const again = yield* dispatches.claim({
        runId: made.id,
        claimedBy: "worker-b",
        kinds: KINDS,
        now: lapse,
        leaseDurationMs: LEASE,
      });
      expect(again.outcome).toBe("not-pending");
      expect(
        yield* dispatches.renewLease({
          runId: made.id,
          claimedBy: "worker-a",
          now: lapse,
          leaseDurationMs: LEASE,
        }),
      ).toBe(false);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("wake an unclaimed dispatch again, and fail one nobody took past its deadline", () =>
    Effect.gen(function* () {
      const repo = yield* RunRepo;
      const dispatches = yield* RunExecDispatchRepo;
      const db = yield* SealantDB;
      const { owner, workspaceId } = yield* seedOwner;
      const made = runInput(owner, workspaceId);
      yield* repo.createRun(made);
      // Created a day and a minute before T0, its wake-up a minute before it.
      yield* db
        .update(runExecDispatches)
        .set({ createdAt: at(-24 * 60 * 60_000 - 60_000), wokenAt: at(-60_000) })
        .where(eq(runExecDispatches.runId, made.id));

      const unclaimed = yield* dispatches.listUnclaimed({ wokenBefore: at(-30_000), limit: 1000 });
      expect(unclaimed.map((row) => row.runId)).toContain(made.id);
      yield* dispatches.markWoken({ runId: made.id, now: at(0) });
      const after = yield* dispatches.listUnclaimed({ wokenBefore: at(-30_000), limit: 1000 });
      expect(after.map((row) => row.runId)).not.toContain(made.id);

      const createdBefore = at(-24 * 60 * 60_000);
      const expired = yield* dispatches.listExpiredUnclaimed({ createdBefore, limit: 1000 });
      expect(expired.map((row) => row.runId)).toContain(made.id);
      const settled = yield* dispatches.expireUnclaimed({
        runId: made.id,
        createdBefore,
        now: at(0),
        errorMessage: "nobody took it",
      });
      expect(settled).toMatchObject({ outcome: "settled", run: { status: "failed" } });
      expect(yield* rowsOf(made.id)).toMatchObject({ dispatch: undefined });
      expect(yield* activeRuns(owner)).toEqual([]);
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
