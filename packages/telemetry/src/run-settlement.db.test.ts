/**
 * A run's failure is written only while the run has not settled: a completed run whose completion
 * answer was lost stays completed when its recorder then writes the run off as failed. A session
 * and its run settle together or not at all. Against a real Postgres, gated on
 * SEALANT_TEST_DATABASE_URL (or DATABASE_URL) like the other db suites.
 */
import { describe, expect, layer } from "@effect/vitest";
import {
  RunRepo,
  RunRepoUnexpectedError,
  runs,
  SealantDB,
  user,
  WorkspaceSessionRepo,
  workspaceSessions,
  workspaces,
  DatabaseTransactionLayer,
  RunRepoLayer,
  WorkspaceSessionRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted, Result } from "effect";

import { settleSessionRecord } from "./session-settlement.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const TAG = "it_run_settlement";
const userId = `user_${TAG}`;
const workspaceId = `ws_${TAG}`;
const completedRunId = `run_completed_${TAG}`;
const runningRunId = `run_running_${TAG}`;
const sessionWorkspaceId = `ws_session_${TAG}`;
const sessionRunId = `run_session_${TAG}`;
const sessionId = `ses_${TAG}`;

describe.skipIf(DATABASE_URL === undefined)("a run's failure write (real Postgres)", () => {
  const db = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""));
  const serviceLayer = Layer.mergeAll(db, RunRepoLayer.layer.pipe(Layer.provide(db)));

  const cleanup = Effect.gen(function* () {
    const handle = yield* SealantDB;
    // Constant test ids only.
    yield* handle.execute(`DELETE FROM "workspaces" WHERE "id" = '${workspaceId}'`); // cascades
    yield* handle.execute(`DELETE FROM "user" WHERE "id" = '${userId}'`);
  });
  const Fixture = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* cleanup;
          const handle = yield* SealantDB;
          const now = new Date();
          yield* handle.insert(user).values({
            id: userId,
            name: TAG,
            email: `${userId}@example.test`,
            createdAt: now,
            updatedAt: now,
          });
          yield* handle
            .insert(workspaces)
            .values({ id: workspaceId, ownerUserId: userId, createdAt: now, updatedAt: now });
          yield* handle.insert(runs).values(
            [completedRunId, runningRunId].map((id) => ({
              id,
              workspaceId,
              ownerUserId: userId,
              harnessId: "exec",
              createdAt: now,
              updatedAt: now,
            })),
          );
        }).pipe(Effect.provide(db));
      }),
      () =>
        Effect.gen(function* () {
          yield* cleanup.pipe(Effect.provide(db));
        }).pipe(Effect.orDie),
    ),
  );

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect("leaves a completed run completed, and fails a running one", () =>
      Effect.gen(function* () {
        const outcome = yield* Effect.gen(function* () {
          const repo = yield* RunRepo;
          yield* repo.claimRunForExec({ id: completedRunId });
          yield* repo.markRunCompleted({ id: completedRunId, exitCode: 0 });
          const overwritten = yield* repo.markRunFailed({
            id: completedRunId,
            errorMessage: "Run execution failed before completion.",
          });
          yield* repo.claimRunForExec({ id: runningRunId });
          const failed = yield* repo.markRunFailed({
            id: runningRunId,
            errorMessage: "Run execution failed before completion.",
          });
          return {
            overwritten,
            completed: yield* repo.getRunById(completedRunId),
            failed,
          };
        }).pipe(Effect.provide(serviceLayer));
        expect(outcome.overwritten).toBeNull();
        expect(outcome.completed).toMatchObject({
          status: "completed",
          exitCode: 0,
          errorMessage: null,
        });
        expect(outcome.failed).toMatchObject({
          status: "failed",
          errorMessage: "Run execution failed before completion.",
        });
      }),
    );
  });
});

describe.skipIf(DATABASE_URL === undefined)("a session's settlement (real Postgres)", () => {
  const db = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""));
  const repos = Layer.mergeAll(
    WorkspaceSessionRepoLayer.layer,
    RunRepoLayer.layer,
    DatabaseTransactionLayer.layer,
  ).pipe(Layer.provideMerge(db));
  /** The run repository, with the run's completion failing as an interrupted write would. */
  const failingRuns = Layer.effect(
    RunRepo,
    Effect.map(Effect.service(RunRepo), (live) =>
      RunRepo.of({
        ...live,
        markRunCompleted: () =>
          Effect.fail(
            new RunRepoUnexpectedError({
              operation: "markRunCompleted",
              message: "the connection dropped",
              cause: new Error("the connection dropped"),
            }),
          ),
      }),
    ),
  ).pipe(Layer.provide(RunRepoLayer.layer));
  const completionFails = Layer.mergeAll(
    WorkspaceSessionRepoLayer.layer,
    failingRuns,
    DatabaseTransactionLayer.layer,
  ).pipe(Layer.provideMerge(db));

  const cleanup = Effect.gen(function* () {
    const handle = yield* SealantDB;
    // Constant test ids only; the run and session go with the workspace.
    yield* handle.execute(`DELETE FROM "workspaces" WHERE "id" = '${sessionWorkspaceId}'`);
  });
  const Fixture = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* cleanup;
          const handle = yield* SealantDB;
          yield* handle
            .insert(user)
            .values({ id: userId, name: TAG, email: `${userId}@example.test` })
            .onConflictDoNothing();
          yield* handle.insert(workspaces).values({ id: sessionWorkspaceId, ownerUserId: userId });
          yield* handle.insert(runs).values({
            id: sessionRunId,
            workspaceId: sessionWorkspaceId,
            ownerUserId: userId,
            harnessId: "exec",
            mode: "interactive",
          });
          yield* handle.insert(workspaceSessions).values({
            id: sessionId,
            workspaceId: sessionWorkspaceId,
            runId: sessionRunId,
            ownerUserId: userId,
            argv: ["/bin/bash"],
            cols: 80,
            rows: 24,
            status: "running",
            daemonSessionId: "dsess",
            daemonProcessId: "proc",
          });
        }).pipe(Effect.provide(db));
      }),
      () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            yield* cleanup;
            const handle = yield* SealantDB;
            yield* handle.execute(`DELETE FROM "user" WHERE "id" = '${userId}'`);
          }).pipe(Effect.provide(db));
        }).pipe(Effect.orDie),
    ),
  );

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "writes neither the session's end nor its run's when the run's write fails, then both",
      () =>
        Effect.gen(function* () {
          const settle = settleSessionRecord(
            { id: sessionId, runId: sessionRunId },
            { status: "exited", exit: { exitCode: 3 } },
          );
          const rows = Effect.gen(function* () {
            return {
              session: yield* (yield* WorkspaceSessionRepo).getSessionById(sessionId),
              run: yield* (yield* RunRepo).getRunById(sessionRunId),
            };
          });

          const interrupted = yield* Effect.gen(function* () {
            yield* (yield* RunRepo).markRunRunning({ id: sessionRunId });
            const result = yield* Effect.result(settle);
            return { result, ...(yield* rows) };
          }).pipe(Effect.provide(completionFails));
          expect(Result.isFailure(interrupted.result)).toBe(true);
          expect(interrupted.session).toMatchObject({ status: "running", exitCode: null });
          expect(interrupted.run).toMatchObject({ status: "running" });

          const settled = yield* Effect.gen(function* () {
            const first = yield* settle;
            // A second settler finds the session ended and writes nothing over it.
            const second = yield* settleSessionRecord(
              { id: sessionId, runId: sessionRunId },
              { status: "failed", sessionError: "late", runError: "late" },
            );
            return { first, second, ...(yield* rows) };
          }).pipe(Effect.provide(repos));
          expect(settled.first).toMatchObject({ status: "exited", exitCode: 3 });
          expect(settled.second).toMatchObject({ status: "exited", exitCode: 3 });
          expect(settled.session).toMatchObject({ status: "exited", exitCode: 3 });
          expect(settled.run).toMatchObject({
            status: "completed",
            exitCode: 3,
            errorMessage: null,
          });
        }),
    );
  });
});
