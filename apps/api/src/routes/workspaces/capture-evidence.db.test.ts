/**
 * Review 5 #3 against a REAL Postgres: every capture status sealant relays from an executor through
 * the public flush and status routes is evidence about that executor's disk. sealant had observed a
 * complete final flush (and the control plane holds a seal of it); new work arrives; a FINAL or
 * a status read through the API says `snapshot-failed`. That answer is recorded against the run's
 * executor before it is returned, so the older seal is no longer accepted at stop and the older
 * complete no longer lets the ended executor's disk go. Ordered by when sealant read it: a delayed
 * older complete (a drain's slow write, a late relayed answer) never rolls the record back.
 * Gated on SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  workspaceAttempts,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceBuildJobStateRepo,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
  type WorkspaceCaptureDrainRepoService,
  WorkspaceCaptureObservationRepo,
  type WorkspaceCaptureObservationRepoService,
  WorkspaceCaptureDeletionRepo,
  type WorkspaceCaptureDeletionRepoService,
  WorkspaceCaptureRecoveryRepo,
  type WorkspaceCaptureRecoveryRepoService,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  SealantDBLayer,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { attemptSnapshotRow, runtimeInstanceRow, workspaceRow } from "@sealant/db/testing/rows";
import { newWorkspaceSchema } from "@sealant/validators";
import {
  DaemonConnections,
  decideExecutorDeletion,
  recordedDeletionEvidence,
  SealantRuntime,
  storedCaptureStatus,
  TransportError,
  type CaptureFlushReport,
  type SealantRuntimeService,
  type SealantSession,
} from "@sealant/workspaces";
import { captureDrainLedgerOn } from "@sealant/workspaces/testing/capture-drain-ledger";
import { Effect, Layer, Redacted, Schema } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import { WorkspaceLifecyclePublisherService } from "../../services/control-plane-capabilities/service.js";
import {
  flushWorkspaceCapture,
  getWorkspaceCaptureStatus,
  stopWorkspace,
} from "./workspaces.module.js";

/** The 4 repositories that replaced `WorkspaceCaptureDrainRepo`, as one handle for the tests below. */
type CaptureLedger = WorkspaceCaptureDrainRepoService &
  WorkspaceCaptureObservationRepoService &
  WorkspaceCaptureDeletionRepoService &
  WorkspaceCaptureRecoveryRepoService;
const CaptureLedger: Effect.Effect<
  CaptureLedger,
  never,
  | WorkspaceCaptureDrainRepo
  | WorkspaceCaptureObservationRepo
  | WorkspaceCaptureDeletionRepo
  | WorkspaceCaptureRecoveryRepo
> = Effect.gen(function* () {
  return {
    ...(yield* WorkspaceCaptureDrainRepo),
    ...(yield* WorkspaceCaptureObservationRepo),
    ...(yield* WorkspaceCaptureDeletionRepo),
    ...(yield* WorkspaceCaptureRecoveryRepo),
  };
});

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const SAVED: CaptureFlushReport = {
  epoch: 3,
  worktreeId: "wt_1",
  headN: 7,
  pending: 0,
  stagedBytes: 0,
  uploadedObjects: 2,
  uploadedBytes: 4096,
  registered: 2,
  fenced: false,
  paused: false,
  refused: [],
  complete: true,
};
const NOT_SAVED: CaptureFlushReport = {
  ...SAVED,
  complete: false,
  incompleteReason: "snapshot-failed",
  unreadable: 1,
  unreadablePaths: ["unique-work.txt"],
};

/** A position in the executor's own history (sealantd's stamp). */
const origin = (observation: number) => ({
  epoch: 3,
  launch: "launch-1",
  bootId: "boot-1",
  bootGeneration: 1,
  observation,
  headN: 7,
});
const deletionAfterExit = (runId: string) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const ledger = captureDrainLedgerOn(db, { owner: "evidence-test", leaseMs: 60_000 });
    const record = yield* ledger.read(runId);
    return decideExecutorDeletion({
      captureSourced: true,
      runtime: "exited",
      ...recordedDeletionEvidence(record, {
        runId,
        resourceId: "container_1",
        reference: "container_1",
      }),
    });
  });

describe.skipIf(DATABASE_URL === undefined)(
  "capture observations relayed by the API are evidence (Postgres, review 5 #3)",
  () => {
    const owner = `user_capture_evidence_${randomUUID()}`;
    const Fixture = Layer.effectDiscard(
      Effect.gen(function* () {
        const db = yield* SealantDB;
        yield* db
          .insert(user)
          .values({ id: owner, name: "evidence", email: `${owner}@example.test` });
      }),
    ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

    layer(Fixture, { excludeTestServices: true })((it) => {
      /**
       * What the daemon answers each round trip, in order (the last repeats): a status, `closed`
       * (the request went out and the connection closed before the answer: a lost answer), or
       * `unreachable` (no connection at all).
       */
      type Answer = CaptureFlushReport | "closed" | "unreachable";
      const setup = (script: readonly Answer[] = [NOT_SAVED]) =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const runId = `run_capture_evidence_${randomUUID()}`;
          yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: owner });
          const workspace = workspaceRow({
            id: `ws_${runId}`,
            ownerUserId: owner,
            latestRunId: runId,
            status: "ready",
          });
          const spec = Schema.decodeUnknownSync(newWorkspaceSchema)({
            sources: {
              workspace: {
                kind: "capture",
                endpoint: "https://mend.example.test/session/s1",
                worktreeId: "wt_1",
              },
            },
            harness: { id: "claude-code" },
          });
          const instance = runtimeInstanceRow({
            runId,
            status: "ready",
            adapter: "docker",
            endpoint: "unix:///run/sealant/evidence.sock",
            resourceId: "container_1",
            reference: "container_1",
          });
          const calls: string[] = [];
          let step = 0;
          const next = () => script[Math.min(step++, script.length - 1)] ?? NOT_SAVED;
          const answer = (call: string) =>
            Effect.suspend(() => {
              calls.push(call);
              const scripted = next();
              return scripted === "closed" || scripted === "unreachable"
                ? Effect.fail(
                    new TransportError({
                      operation: call === "flush" ? "captureFlush" : "captureStatus",
                      message: "connection closed",
                      cause: new Error("connection closed"),
                    }),
                  )
                : Effect.succeed(scripted);
            });
          const daemon = fakeService<SealantSession>({
            captureFlush: () => answer("flush"),
            captureStatus: () => answer("status"),
          });
          // `unreachable` fails at connect: the connection never opens.
          const connect = () =>
            Effect.suspend(() =>
              script[Math.min(step, script.length - 1)] === "unreachable"
                ? Effect.fail(
                    new TransportError({
                      operation: "connect",
                      message: "connection refused",
                      cause: new Error("connection refused"),
                    }),
                  ).pipe(Effect.tap(() => Effect.sync(() => (step += 1))))
                : Effect.succeed(daemon),
            );
          const serviceLayer = Layer.mergeAll(
            testApiEnv(),
            Layer.mock(WorkspaceRepo, {
              getWorkspaceById: () => Effect.succeed(workspace),
              setWorkspaceStatus: () => Effect.succeed(workspace),
            }),
            Layer.mock(WorkspaceAttemptRepo, {
              getAttemptSnapshotByRunId: () =>
                Effect.succeed(attemptSnapshotRow({ resolvedSpecPayload: spec })),
              getAttemptById: () => Effect.succeed(undefined),
            }),
            Layer.mergeAll(
              Layer.mock(WorkspaceBuildJobRepo, {
                getLatestJobByRunId: () => Effect.succeed(undefined),
              }),
              Layer.mock(WorkspaceBuildJobStateRepo, {}),
            ),
            Layer.mergeAll(
              Layer.mock(WorkspaceRuntimeInstanceRepo, {
                getRuntimeInstanceByRunId: () => Effect.succeed(instance),
                markStopRequested: () => Effect.void,
              }),
              Layer.mock(WorkspaceRuntimeLaunchRepo, {}),
              Layer.mock(WorkspaceRuntimeRemainsRepo, {}),
            ),
            Layer.mergeAll(
              WorkspaceCaptureDrainRepoLayer.layer,
              WorkspaceCaptureObservationRepoLayer.layer,
              WorkspaceCaptureDeletionRepoLayer.layer,
              WorkspaceCaptureRecoveryRepoLayer.layer,
            ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
            Layer.succeed(SealantRuntime, fakeService<SealantRuntimeService>({ connect })),
            // A stop asks nothing of the daemon; it only lets its pooled connections go.
            Layer.mock(DaemonConnections, { evict: () => Effect.void }),
            Layer.succeed(WorkspaceLifecyclePublisherService, {
              publishStopRequested: () => Effect.void,
            }),
          );
          const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<typeof serviceLayer>>) =>
            effect.pipe(Effect.provide(serviceLayer));
          const drains = <A, E>(use: (repo: CaptureLedger) => Effect.Effect<A, E>) =>
            run(
              Effect.gen(function* () {
                return yield* use(yield* CaptureLedger);
              }),
            );
          return { runId, workspaceId: workspace.id, run, drains, calls };
        });

      /** sealant earlier read the final flush complete from this executor (a drain, at `atMs`). */
      const seedSaved = (
        drains: Effect.Success<ReturnType<typeof setup>>["drains"],
        runId: string,
        atMs: number,
      ) =>
        drains((repo) =>
          repo.recordStatus({
            runId,
            status: storedCaptureStatus(SAVED),
            observedAt: new Date(atMs),
          }),
        );

      for (const route of ["flush", "status"] as const) {
        it.effect(
          `records a ${route} answer that says not saved: the older seal and complete no longer count`,
          () =>
            Effect.gen(function* () {
              const { runId, workspaceId, run, drains } = yield* setup();
              const sealedAtMs = Date.now() - 5 * 60_000;
              expect(yield* seedSaved(drains, runId, sealedAtMs - 1_000)).toBe(true);
              // Before the relayed answer the old complete would let the ended executor go.
              expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: true });

              const answer = yield* run(
                route === "flush"
                  ? flushWorkspaceCapture({
                      workspaceId,
                      payload: { ownerUserId: owner, kind: "final" },
                    })
                  : getWorkspaceCaptureStatus({ workspaceId, query: { ownerUserId: owner } }),
              );
              expect(answer).toMatchObject({
                complete: false,
                incompleteReason: "snapshot-failed",
              });

              const row = yield* drains((repo) => repo.getByRunId(runId));
              expect(row?.lastStatus).toMatchObject({
                complete: false,
                incompleteReason: "snapshot-failed",
              });

              // The control plane then attests the older seal (its FINAL answer was lost): refused.
              const stop = yield* run(
                stopWorkspace({
                  workspaceId,
                  payload: {
                    ownerUserId: owner,
                    completion: {
                      executorId: "container_1",
                      epoch: 3,
                      captureN: 7,
                      sealedAt: new Date(sealedAtMs).toISOString(),
                    },
                  },
                }),
              );
              expect(stop.completion).toMatchObject({ outcome: "ignored" });
              // And the ended executor's disk is kept: nothing says its newest work is saved.
              expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: false });
            }),
        );
      }

      // Review 7 #5 (decision 21): once a deleter holds the executor's removal, the public routes
      // ask its daemon nothing — no observation is admitted after the authorization.
      for (const route of ["flush", "status"] as const) {
        it.effect(
          `asks nothing through the ${route} route while the executor's removal is held`,
          () =>
            Effect.gen(function* () {
              const db = yield* SealantDB;
              const { runId, workspaceId, run, drains, calls } = yield* setup();
              expect(yield* seedSaved(drains, runId, Date.now() - 60_000)).toBe(true);
              const ledger = captureDrainLedgerOn(db, { owner: "evidence-test", leaseMs: 60_000 });
              const record = yield* ledger.read(runId);
              const authorization = yield* ledger.authorizeDeletion(
                runId,
                record.readable ? (record.entry?.evidenceVersion ?? 0) : -1,
              );
              expect(authorization.kind).toBe("authorized");
              yield* Effect.flip(
                run(
                  route === "flush"
                    ? flushWorkspaceCapture({
                        workspaceId,
                        payload: { ownerUserId: owner, kind: "final" },
                      })
                    : getWorkspaceCaptureStatus({ workspaceId, query: { ownerUserId: owner } }),
                ),
              );
              expect(calls).toEqual([]);
              const row = yield* drains((repo) => repo.getByRunId(runId));
              expect(row?.lastStatus).toMatchObject({ complete: true });
              expect(row?.deletionState).toBe("deleting");
            }),
        );
      }

      it.effect("never lets a delayed older complete roll back a newer not-saved observation", () =>
        Effect.gen(function* () {
          const { runId, workspaceId, run, drains } = yield* setup();
          // A complete asked for BEFORE the relayed not-saved answer, recorded after it: nothing
          // orders the two (no executor position), so it cannot make the record complete.
          yield* drains((repo) => repo.openObservation({ runId, token: "delayed", ttlMs: 60_000 }));
          yield* run(getWorkspaceCaptureStatus({ workspaceId, query: { ownerUserId: owner } }));
          expect(
            yield* drains((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(SAVED),
                observedAt: new Date(Date.now() + 60_000),
                fence: "delayed",
              }),
            ),
          ).toBe(false);
          const row = yield* drains((repo) => repo.getByRunId(runId));
          expect(row?.lastStatus).toMatchObject({
            complete: false,
            incompleteReason: "snapshot-failed",
          });
          expect(row?.observationFences).toEqual({});

          // A complete asked for after it was recorded does replace it.
          yield* drains((repo) => repo.openObservation({ runId, token: "later", ttlMs: 60_000 }));
          expect(
            yield* drains((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(SAVED),
                observedAt: new Date(0),
                fence: "later",
              }),
            ),
          ).toBe(true);
          expect((yield* drains((repo) => repo.getByRunId(runId)))?.lastStatus).toMatchObject({
            complete: true,
          });
        }),
      );

      // Review 6 #6: evidence is ordered by the executor's history (and, where that is silent, by
      // causality on the database's one clock), never by the reading worker's clock. A worker whose
      // clock ran five seconds ahead recorded a complete; the API then receives a failure from the
      // same executor — at the same epoch and head, or a later one. The failure stands.
      for (const { name, epoch, headN } of [
        { name: "same epoch and head", epoch: 3, headN: 7 },
        { name: "higher epoch and head", epoch: 4, headN: 8 },
      ]) {
        it.effect(
          `records a failure received after a complete whose reader's clock ran ahead: ${name}`,
          () =>
            Effect.gen(function* () {
              const { runId, workspaceId, run, drains } = yield* setup([
                { ...NOT_SAVED, epoch, headN },
              ]);
              expect(yield* seedSaved(drains, runId, Date.now() + 5_000)).toBe(true);
              const answer = yield* run(
                getWorkspaceCaptureStatus({ workspaceId, query: { ownerUserId: owner } }),
              );
              expect(answer.complete).toBe(false);
              expect((yield* drains((repo) => repo.getByRunId(runId)))?.lastStatus).toMatchObject({
                complete: false,
                epoch,
                headN,
              });
              expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: false });
            }),
        );
      }

      it.effect(
        "orders two answers by the executor's own positions, whichever was recorded last",
        () =>
          Effect.gen(function* () {
            const { runId, drains } = yield* setup();
            yield* drains((repo) => repo.openObservation({ runId, token: "a", ttlMs: 60_000 }));
            yield* drains((repo) => repo.openObservation({ runId, token: "b", ttlMs: 60_000 }));
            // The later failure (observation 9) is recorded first; the earlier complete (8) after it.
            yield* drains((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus({ ...NOT_SAVED, origin: origin(9) }),
                observedAt: new Date(0),
                fence: "b",
              }),
            );
            expect(
              yield* drains((repo) =>
                repo.recordStatus({
                  runId,
                  status: storedCaptureStatus({ ...SAVED, origin: origin(8) }),
                  observedAt: new Date(Date.now() + 3_600_000),
                  fence: "a",
                }),
              ),
            ).toBe(false);
            expect((yield* drains((repo) => repo.getByRunId(runId)))?.lastStatus).toMatchObject({
              complete: false,
              origin: origin(9),
            });
          }),
      );

      // Review 9 #4 (decision 25): a recovery boot's failure that no position orders against the
      // seal is not erased by boot 1's delayed pre-seal answer arriving after it; the stop refuses
      // the seal, whose position covers the delayed answer but not the failure.
      it.effect(
        "refuses a seal that covers the latest answer but not an unsaved answer no later one covers",
        () =>
          Effect.gen(function* () {
            const { runId, workspaceId, run, drains } = yield* setup();
            for (const token of ["old-a", "saved-a", "failed-b"]) {
              yield* drains((repo) => repo.openObservation({ runId, token, ttlMs: 60_000 }));
            }
            const record = (status: CaptureFlushReport, fence: string) =>
              drains((repo) =>
                repo.recordStatus({
                  runId,
                  status: storedCaptureStatus(status),
                  observedAt: new Date(),
                  fence,
                }),
              );
            yield* record({ ...SAVED, origin: origin(100) }, "saved-a");
            yield* record(
              { ...NOT_SAVED, origin: { ...origin(1), bootId: "boot-2", bootGeneration: 0 } },
              "failed-b",
            );
            yield* record(
              { ...NOT_SAVED, incompleteReason: "sealing", origin: origin(90) },
              "old-a",
            );
            const row = yield* drains((repo) => repo.getByRunId(runId));
            expect(row?.lastStatus).toMatchObject({ origin: origin(90) });
            expect(row?.observationFences).toEqual({});
            const stop = yield* run(
              stopWorkspace({
                workspaceId,
                payload: {
                  ownerUserId: owner,
                  completion: {
                    executorId: "container_1",
                    epoch: 3,
                    captureN: 7,
                    origin: origin(100),
                  },
                },
              }),
            );
            expect(stop.completion).toMatchObject({ outcome: "ignored" });
            expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: false });
          }),
      );

      // Review 6 #5: a received answer whose recording fails fences the executor: nothing sealant
      // holds of it counts as current, so the older complete no longer lets its disk go — not now,
      // and not after the fault is gone, until a later observation is recorded.
      it.effect("keeps the executor unknown when recording a received answer fails", () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const { runId, workspaceId, run, drains } = yield* setup();
          expect(yield* seedSaved(drains, runId, Date.now() - 5_000)).toBe(true);
          expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: true });
          const name = `refuse_incomplete_${randomUUID().replaceAll("-", "")}`;
          // One statement per query: the driver prepares every query, and Postgres prepares a single
          // command.
          yield* Effect.andThen(
            db.execute(
              `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.run_id = '${runId}' AND NEW.last_status->>'complete' = 'false' THEN RAISE EXCEPTION 'injected observation write failure'; END IF; RETURN NEW; END $$`,
            ),
            db.execute(
              `CREATE TRIGGER ${name} BEFORE INSERT OR UPDATE ON workspace_capture_drains FOR EACH ROW EXECUTE FUNCTION ${name}()`,
            ),
          );
          const answer: CaptureFlushReport = yield* run(
            getWorkspaceCaptureStatus({ workspaceId, query: { ownerUserId: owner } }),
          ).pipe(
            Effect.ensuring(
              Effect.andThen(
                db.execute(`DROP TRIGGER ${name} ON workspace_capture_drains`),
                db.execute(`DROP FUNCTION ${name}()`),
              ).pipe(Effect.orDie),
            ),
          );
          // The caller received the answer; the record could not take it.
          expect(answer).toMatchObject({ complete: false, incompleteReason: "snapshot-failed" });
          const row = yield* drains((repo) => repo.getByRunId(runId));
          expect(row?.lastStatus).toMatchObject({ complete: true });
          expect(Object.keys(row?.observationFences ?? {})).toHaveLength(1);
          // The fault is gone; the old complete still does not let the ended executor go.
          expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: false });
          const ledger = captureDrainLedgerOn(db, { owner: "evidence-test", leaseMs: 60_000 });
          const record = yield* ledger.read(runId);
          expect(
            yield* ledger.authorizeDeletion(
              runId,
              record.readable ? (record.entry?.evidenceVersion ?? 0) : -1,
            ),
          ).toMatchObject({ kind: "changed" });
        }),
      );

      // Review 6 #4: a FINAL relay reads its lost answer again and receives "not saved"; the FINAL
      // asked again loses its answer too, and then the daemon is gone. The received "not saved" is
      // recorded before the FINAL is asked again, and it is what the caller gets back.
      it.effect(
        "records and returns a re-read failure when the FINAL asked again loses its answer",
        () =>
          Effect.gen(function* () {
            const { runId, workspaceId, run, drains, calls } = yield* setup([
              "closed",
              NOT_SAVED,
              "closed",
              "unreachable",
            ]);
            expect(yield* seedSaved(drains, runId, Date.now() - 5_000)).toBe(true);
            const answer = yield* run(
              flushWorkspaceCapture({
                workspaceId,
                payload: { ownerUserId: owner, kind: "final" },
              }),
            );
            expect(calls.slice(0, 3)).toEqual(["flush", "status", "flush"]);
            expect(answer).toMatchObject({ complete: false, incompleteReason: "snapshot-failed" });
            const row = yield* drains((repo) => repo.getByRunId(runId));
            expect(row?.lastStatus).toMatchObject({
              complete: false,
              incompleteReason: "snapshot-failed",
            });
            // Every observation resolved: the lost ones received nothing.
            expect(row?.observationFences).toEqual({});
            expect(yield* deletionAfterExit(runId)).toMatchObject({ delete: false });
          }),
      );
    });
  },
);
