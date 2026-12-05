/**
 * The run repository's reads and terminal writes against a real, migrated Postgres: every running
 * interactive run is listed however many newer runs are running, and a run that failed is never
 * rewritten as completed. Gated on SEALANT_TEST_DATABASE_URL (a disposable database; rows go under
 * a fresh owner, removed at the end).
 */
import { randomUUID } from "node:crypto";

import * as PgClient from "@effect/sql-pg/PgClient";
import { describe, expect, it } from "@effect/vitest";
import { eq } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";

import { SealantDB } from "../client/service.js";
import * as SealantDBLayer from "../client/layer.js";
import { user } from "../schema/auth.js";
import { runs, workspaces } from "../schema/control-plane.js";
import { RunRepo } from "./runs/service.js";
import * as RunRepoLayer from "./runs/layer.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const TestLayer = RunRepoLayer.layer.pipe(
  Layer.provideMerge(SealantDBLayer.layer),
  Layer.provideMerge(PgClient.layer({ url: Redacted.make(DATABASE_URL ?? "") })),
);

/** A fresh owner and workspace, removed with the owner when the test ends. */
const seedOwner = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  const workspaceId = `ws_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db.insert(user).values({ id: owner, name: "runs", email: `${owner}@example.test` });
  yield* db.insert(workspaces).values({ id: workspaceId, ownerUserId: owner });
  return { owner, workspaceId };
});

describe.skipIf(DATABASE_URL === undefined)("the run repository (Postgres)", () => {
  it.live(
    "lists an old running interactive run behind more than a hundred newer running runs",
    () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const repo = yield* RunRepo;
        const { owner, workspaceId } = yield* seedOwner;
        const row = (id: string, mode: "interactive" | "one-shot", createdAt: Date) => ({
          id,
          workspaceId,
          ownerUserId: owner,
          harnessId: "custom",
          mode,
          status: "running" as const,
          createdAt,
        });

        // The live session started first; 120 one-shot runs started after it and still run.
        const session = `run_${randomUUID()}`;
        yield* db.insert(runs).values(row(session, "interactive", new Date(Date.now() - 60_000)));
        yield* db
          .insert(runs)
          .values(
            Array.from({ length: 120 }, (_, index) =>
              row(`run_${randomUUID()}`, "one-shot", new Date(Date.now() + index)),
            ),
          );
        const ended = `run_${randomUUID()}`;
        yield* db
          .insert(runs)
          .values({ ...row(ended, "interactive", new Date()), status: "completed" as const });

        const listed = yield* repo.listRunningInteractiveRuns();
        const ids = listed.map((run) => run.id);
        expect(ids).toContain(session);
        expect(listed.find((run) => run.id === session)).toEqual({ id: session, workspaceId });
        expect(ids).not.toContain(ended);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );

  it.live("leaves a failed run failed when its completion arrives late", () =>
    Effect.gen(function* () {
      const repo = yield* RunRepo;
      const { owner, workspaceId } = yield* seedOwner;
      const reaped = `run_${randomUUID()}`;
      const live = `run_${randomUUID()}`;
      for (const id of [reaped, live]) {
        yield* repo.createRun({ id, workspaceId, ownerUserId: owner, harnessId: "custom" });
        yield* repo.claimRunForExec({ id });
      }

      // The reaper failed the run after its worker's lease lapsed; the worker then finished.
      yield* repo.markRunFailed({ id: reaped, errorMessage: "The worker was lost." });
      const late = yield* repo.markRunCompleted({ id: reaped, exitCode: 0 });
      const completed = yield* repo.markRunCompleted({ id: live, exitCode: 0 });

      expect(late).toBeNull();
      expect(yield* repo.getRunById(reaped)).toMatchObject({
        status: "failed",
        exitCode: null,
        errorMessage: "The worker was lost.",
      });
      expect(completed).toMatchObject({ status: "completed", exitCode: 0 });
    }).pipe(Effect.scoped, Effect.provide(TestLayer)),
  );
});
