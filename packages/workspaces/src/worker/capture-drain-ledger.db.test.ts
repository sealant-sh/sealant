/**
 * The drain ledger against a REAL Postgres, as two workers see it: two database clients, two
 * owners, one `workspace_capture_drains` table. Gated on SEALANT_TEST_DATABASE_URL (a disposable
 * database with the migrations applied; it writes rows under fresh ids and leaves them) so it
 * skips where none is configured.
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/capture-drain-ledger.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { afterAll, describe, expect, layer } from "@effect/vitest";
import {
  type DB,
  SealantDB,
  user,
  workspaceAttempts,
  type WorkspaceCaptureDeletionRequest,
  WorkspaceCaptureDrainRepo,
  WorkspaceRuntimeInstanceRepo,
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
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
} from "@sealant/db";
import * as ledgerWrites from "@sealant/db/testing/capture-ledger-writes";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import * as review9 from "@sealant/db/testing/review9-capture-drains";
import * as review11 from "@sealant/db/testing/review11-capture-drains";
import { Deferred, Effect, Exit, Layer } from "effect";

import { removalRefused } from "../runtime/runtime-adapter.js";
import type { SealantTarget } from "../sealantd/runtime/service.js";
import { captureStatus, fakeCaptureDaemon, savedStatus } from "./capture-daemon.fixture.js";
import { captureDrainLedgerOn } from "./capture-drain-ledger.fixture.js";
import { storedCaptureStatus } from "./capture-drain-ledger.js";
import {
  attestedCompleteFor,
  drainCaptureBeforeStop,
  observedComplete,
  removeUnderDeletion,
  type CaptureDrainLedger,
} from "./capture-drain.js";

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

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
/** The executor a rolling-deploy case reads completion for: the run itself, no runtime. */
const rollingExecutor = (runId: string) => ({ runId, resourceId: null, reference: null });

/** A recovery ticket that holds no claim: admission answers only what excludes a recovery. */
const NO_CLAIM = { token: "no-recovery-claim" };

const TARGET: SealantTarget = { kind: "unix-socket", socketPath: "/run/sealant/control.sock" };

const worker = (db: DB, owner: string, leaseMs = 60_000): CaptureDrainLedger =>
  captureDrainLedgerOn(db, { owner, leaseMs });

describe.skipIf(DATABASE_URL === undefined)("capture drain ledger (Postgres, two workers)", () => {
  let dbA: DB;
  let dbB: DB;
  const userId = `user_ledger_${randomUUID()}`;

  const newRun = () =>
    Effect.gen(function* () {
      const runId = `run_ledger_${randomUUID()}`;
      yield* dbA.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
      return runId;
    });

  const drain = (
    runId: string,
    ledger: CaptureDrainLedger,
    script: Parameters<typeof fakeCaptureDaemon>[0],
  ) => {
    const daemon = fakeCaptureDaemon(script);
    return Effect.runPromise(
      drainCaptureBeforeStop({
        runId,
        target: TARGET,
        ledger,
        settings: {
          pollIntervalMs: 5,
          stallWindowMs: 60_000,
          unreachableWindowMs: 60_000,
          requestTimeoutMs: 60_000,
        },
        // Nothing here tests the budget or the request bound: every poll costs real Postgres
        // round trips, so a tight one turns a slow runner into `pending` (#392).
        budgetMs: 60_000,
        label: "db test",
        runtimeState: Effect.succeed("running"),
      }).pipe(Effect.provide(daemon.layer)),
    ).then((outcome) => ({ outcome, daemon }));
  };
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      dbA = yield* Effect.promise(() => databases.open(DATABASE_URL ?? ""));
      dbB = yield* Effect.promise(() => databases.open(DATABASE_URL ?? ""));
      yield* dbA
        .insert(user)
        .values({ id: userId, name: "ledger", email: `${userId}@example.test` });
    }),
  );

  layer(Fixture, { excludeTestServices: true })("on the test database", (it) => {
    it.effect("lets exactly one of many racing workers claim a run", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        const claims = yield* Effect.promise(() =>
          Promise.all(
            Array.from({ length: 12 }, (_, index) =>
              Effect.runPromise(
                worker(index % 2 === 0 ? dbA : dbB, `worker-${String(index)}`).claim(runId),
              ),
            ),
          ),
        );
        expect(claims.filter((claim) => claim !== undefined)).toHaveLength(1);
      }),
    );

    it.effect(
      "refuses worker B while worker A drains, then hands B the run with A's progress",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "worker-a");
          const b = worker(dbB, "worker-b");

          // Worker A's daemon answers one moving status, then holds its final answer until the test
          // opens it: A is mid-drain, its claim held, for exactly as long as B's attempt takes.
          const reached = yield* Deferred.make<void>();
          const open = yield* Deferred.make<void>();
          const inFlight = drain(runId, a, [
            captureStatus({ pending: 2, uploadedBytes: 10 }),
            { gated: savedStatus(), reached, open },
          ]);
          yield* Effect.gen(function* () {
            // A finishing without reaching the gate fails here, not at Vitest's deadline.
            const first = yield* Effect.promise(async () =>
              Promise.race([
                Effect.runPromise(Deferred.await(reached)).then((): "reached" => "reached"),
                inFlight.then((): "finished" => "finished"),
              ]),
            );
            expect(first).toBe("reached");
            const second = yield* Effect.promise(() => drain(runId, b, [savedStatus()]));
            expect(second.outcome.kind).toBe("busy");
            expect(second.daemon.connect).not.toHaveBeenCalled();
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                // Never leave A held on the gate, even when an assertion above failed.
                yield* Deferred.succeed(open, undefined);
              }),
            ),
          );
          expect((yield* Effect.promise(() => inFlight)).outcome.kind).toBe("drained");

          // Released: worker B claims now and loads what worker A recorded.
          const claim = yield* b.claim(runId);
          expect(claim?.entry.last).toMatchObject({ complete: true, pending: 0 });
          expect(claim?.entry.lastProgressAt).toBeTypeOf("number");
        }),
    );

    it.effect(
      "takes over a dead worker's lease once it expires, and fences the dead worker's writes",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const dead = worker(dbA, "worker-dead", 150);
          const live = worker(dbB, "worker-live", 150);

          const deadClaim = yield* dead.claim(runId);
          expect(deadClaim).toBeDefined();
          expect(yield* live.claim(runId)).toBeUndefined();

          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 250)));
          expect(yield* live.claim(runId)).toBeDefined();
          // The dead worker comes back: its progress write is refused, and it gives the drain up.
          expect(
            yield* dead.save(
              runId,
              deadClaim?.token ?? "",
              {
                lastProgressAt: Date.now(),
                last: undefined,
                unreachableSince: undefined,
                keptLogged: false,
                silentLogged: false,
              },
              { state: "saved", detail: "stale" },
            ),
          ).toBe(false);
        }),
    );

    it.effect("fences an exit behind a stop under way, so the planned stop settles stopped", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        const serviceLayer = Layer.mergeAll(
          WorkspaceRuntimeInstanceRepoLayer.layer,
          WorkspaceRuntimeLaunchRepoLayer.layer,
          WorkspaceRuntimeRemainsRepoLayer.layer,
          WorkspaceCaptureDrainRepoLayer.layer,
          WorkspaceCaptureObservationRepoLayer.layer,
          WorkspaceCaptureDeletionRepoLayer.layer,
          WorkspaceCaptureRecoveryRepoLayer.layer,
        ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
        const result = yield* Effect.gen(function* () {
          const instances = yield* WorkspaceRuntimeInstanceRepo;
          yield* instances.upsertRuntimeInstance({
            runId,
            status: "ready",
            adapter: "docker",
            resourceId: "container-1",
            reference: "sealant-x",
          });
          yield* instances.markStopRequested({ runId, stopReason: "user" });
          const exited = yield* instances.markExited({
            runId,
            resourceId: "container-1",
            errorMessage: "exited",
          });
          const stopped = yield* instances.markStopped({ runId, stopReason: "user" });
          return { exited, stopped };
        }).pipe(Effect.provide(serviceLayer));
        expect(result.exited).toBeUndefined();
        expect(result.stopped).toMatchObject({ status: "stopped", stopReason: "user" });
      }),
    );

    it.effect(
      "keeps the first discard request as the audit, and reads it back through the ledger",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const serviceLayer = Layer.mergeAll(
            WorkspaceCaptureDrainRepoLayer.layer,
            WorkspaceCaptureObservationRepoLayer.layer,
            WorkspaceCaptureDeletionRepoLayer.layer,
            WorkspaceCaptureRecoveryRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
          const [first, second] = yield* Effect.gen(function* () {
            const drains = yield* CaptureLedger;
            const a = yield* drains.requestDiscard({ runId, requestedBy: "user_owner" });
            const b = yield* drains.requestDiscard({ runId, requestedBy: "someone_else" });
            return [a, b] as const;
          }).pipe(Effect.provide(serviceLayer));
          expect(first.discardRequestedBy).toBe("user_owner");
          expect(second.discardRequestedBy).toBe("user_owner");
          expect(second.discardRequestedAt?.getTime()).toBe(first.discardRequestedAt?.getTime());
          const read = yield* worker(dbB, "worker-b").read(runId);
          expect(read.readable && read.entry?.discardRequested?.by).toBe("user_owner");
        }),
    );

    it.effect(
      "writes the state its writer gives, discard requested or not, and never relabels a record with a weaker terminal label: discarded as stopped or gone (#613), stopped as gone (SLNT-968)",
      () =>
        Effect.gen(function* () {
          const saved = yield* newRun();
          const discarded = yield* newRun();
          const plain = yield* newRun();
          const serviceLayer = Layer.mergeAll(
            WorkspaceCaptureDrainRepoLayer.layer,
            WorkspaceCaptureObservationRepoLayer.layer,
            WorkspaceCaptureDeletionRepoLayer.layer,
            WorkspaceCaptureRecoveryRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
          const row = (runId: string) =>
            Effect.gen(function* () {
              const stored = yield* (yield* CaptureLedger).getByRunId(runId);
              return { state: stored?.state, detail: stored?.detail };
            }).pipe(Effect.provide(serviceLayer));
          const requestDiscard = (runId: string) =>
            Effect.gen(function* () {
              yield* (yield* CaptureLedger).requestDiscard({
                runId,
                requestedBy: "user_owner",
              });
            }).pipe(Effect.provide(serviceLayer));
          const observe = (
            runId: string,
            state: "stopped" | "gone" | "discarded" | "kept",
            detail: string,
          ) => worker(dbB, "worker-b").observe(runId, { state, detail });

          // A discard requested while a removal authorized on a saved FINAL is under way: the removal
          // was not made on the discard, and its writer's `stopped` stands.
          yield* observe(saved, "kept", "draining");
          yield* requestDiscard(saved);
          yield* observe(saved, "stopped", "the runtime was removed: the final flush was complete");
          expect(yield* row(saved)).toEqual({
            state: "stopped",
            detail: "the runtime was removed: the final flush was complete",
          });
          // And a later pass that finds nothing of it left does not relabel it `gone`: a weaker label
          // never replaces a stronger one (SLNT-968).
          yield* observe(saved, "gone", "nothing of it is left");
          expect(yield* row(saved)).toEqual({
            state: "stopped",
            detail: "the runtime was removed: the final flush was complete",
          });

          // A run removed on its owner's discard reads discarded, and a later pass that finds the
          // runtime gone, or removes its remains, does not relabel it: state and detail both stay.
          yield* observe(discarded, "kept", "kept");
          yield* requestDiscard(discarded);
          yield* observe(discarded, "discarded", "discarded at the owner's request");
          for (const later of ["stopped", "gone"] as const) {
            yield* observe(discarded, later, `a later pass wrote ${later}`);
            expect(yield* row(discarded), later).toEqual({
              state: "discarded",
              detail: "discarded at the owner's request",
            });
          }
          // Another writer of `discarded` is taken as written.
          yield* observe(
            discarded,
            "discarded",
            "the ended runtime was removed: the owner discarded it",
          );
          expect(yield* row(discarded)).toEqual({
            state: "discarded",
            detail: "the ended runtime was removed: the owner discarded it",
          });

          // No discard requested: every state is recorded exactly as written, first write and later.
          for (const written of ["stopped", "kept", "gone", "stopped"] as const) {
            yield* observe(plain, written, written);
            expect(yield* row(plain), written).toEqual({ state: written, detail: written });
          }
        }),
    );

    it.effect(
      "lets one of two simultaneous claims of one worker process through, and neither releases the other",
      () =>
        Effect.gen(function* () {
          // Review 2 RISK: every stop path of a worker shares its lease owner, and the claim admitted a
          // live lease of the same owner, so two drains of one run in one process both ran.
          const runId = yield* newRun();
          const ledger = worker(dbA, "one-worker");
          const claims = yield* Effect.all([ledger.claim(runId), ledger.claim(runId)], {
            concurrency: "unbounded",
          });
          const granted = claims.filter((claim) => claim !== undefined);
          expect(granted).toHaveLength(1);
          // A stale token (another drain's) cannot release the live claim.
          yield* ledger.release(runId, "not-the-holder");
          expect(yield* ledger.claim(runId)).toBeUndefined();
          yield* ledger.release(runId, granted[0]?.token ?? "");
          expect(yield* ledger.claim(runId)).toBeDefined();
        }),
    );

    it.effect(
      "records a retained executor, lists it due, counts attempts, and releases it when stopped",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const serviceLayer = Layer.mergeAll(
            WorkspaceCaptureDrainRepoLayer.layer,
            WorkspaceCaptureObservationRepoLayer.layer,
            WorkspaceCaptureDeletionRepoLayer.layer,
            WorkspaceCaptureRecoveryRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
          const ledger = worker(dbB, "worker-b");
          yield* ledger.markRetained(runId, "executor exited · exit 75");
          yield* ledger.markRetained(runId, "executor exited · again");
          const due = yield* Effect.gen(function* () {
            const drains = yield* CaptureLedger;
            return yield* drains.listRetainedDue({ limit: 1_000 });
          }).pipe(Effect.provide(serviceLayer));
          const row = due.find((candidate) => candidate.runId === runId);
          expect(row).toMatchObject({ retainedReason: "executor exited · again", state: "kept" });
          const later = new Date(Date.now() + 60_000);
          yield* Effect.gen(function* () {
            const drains = yield* CaptureLedger;
            yield* drains.recordRecoveryAttempt({
              runId,
              error: "docker start failed",
              nextRecoveryAt: later,
            });
          }).pipe(Effect.provide(serviceLayer));
          const read = yield* ledger.read(runId);
          expect(read.readable && read.entry?.retained).toMatchObject({
            atMs: row?.retainedAt?.getTime(),
            recoveryAttempts: 1,
            lastRecoveryError: "docker start failed",
            nextRecoveryAtMs: later.getTime(),
          });
          const notDue = yield* Effect.gen(function* () {
            const drains = yield* CaptureLedger;
            return yield* drains.listRetainedDue({ limit: 1_000 });
          }).pipe(Effect.provide(serviceLayer));
          expect(notDue.some((candidate) => candidate.runId === runId)).toBe(false);
          yield* ledger.observe(runId, { state: "stopped", detail: "removed" });
          const released = yield* ledger.read(runId);
          expect(released.readable && released.entry?.retained).toBeUndefined();
        }),
    );

    // `markRetained` is every runtime's (Docker, Kubernetes, MicroVM, Boat): it writes the retention
    // and nothing else, on the database's clock, whatever else the row already holds.
    it.effect.each(["docker", "k8s", "microvm"] as const)(
      "retains a %s executor touching only its retention: the first instant and the schedule stand",
      (adapter) =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const repo = <A, E>(use: (drains: CaptureLedger) => Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              return yield* use(yield* CaptureLedger);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  WorkspaceCaptureDrainRepoLayer.layer,
                  WorkspaceCaptureObservationRepoLayer.layer,
                  WorkspaceCaptureDeletionRepoLayer.layer,
                  WorkspaceCaptureRecoveryRepoLayer.layer,
                ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
              ),
            );
          const read = () =>
            Effect.gen(function* () {
              const row = yield* repo((drains) => drains.getByRunId(runId));
              if (row === undefined) throw new Error("no drain row");
              return row;
            });
          yield* Effect.gen(function* () {
            const instances = yield* WorkspaceRuntimeInstanceRepo;
            yield* instances.upsertRuntimeInstance({ runId, adapter, status: "failed" });
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                WorkspaceRuntimeInstanceRepoLayer.layer,
                WorkspaceRuntimeLaunchRepoLayer.layer,
                WorkspaceRuntimeRemainsRepoLayer.layer,
              ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
            ),
          );
          // No row yet: the retention creates it, due for recovery at once.
          yield* repo((drains) =>
            drains.markRetained({ runId, reason: "executor exited · exit 75" }),
          );
          const first = yield* read();
          expect(first).toMatchObject({
            state: "kept",
            detail: "not saved · retained · executor exited · exit 75",
            retainedReason: "executor exited · exit 75",
            recoveryAttempts: 0,
            evidenceVersion: 0,
            deletionState: null,
            leaseOwner: null,
            discardRequestedAt: null,
          });
          expect(first.retainedAt).not.toBeNull();
          expect(first.nextRecoveryAt).toEqual(first.retainedAt);
          expect(first.observedAt).toEqual(first.retainedAt);
          expect(
            (yield* repo((drains) => drains.listRetainedDue({ limit: 10, runIds: [runId] }))).map(
              (due) => due.runId,
            ),
          ).toEqual([runId]);

          // What the row holds besides the retention: an unsaved answer, the capture token, a drain
          // lease, the owner's discard and a recovery already scheduled.
          const unsaved = captureStatus({
            complete: false,
            incompleteReason: "ship-failed",
            pending: 1,
          });
          const scheduled = new Date(Date.now() + 3_600_000);
          yield* repo((drains) =>
            Effect.gen(function* () {
              yield* drains.recordStatus({
                runId,
                status: storedCaptureStatus(unsaved),
                observedAt: new Date(),
              });
              yield* drains.storeCaptureToken({ runId, sealed: "sealed-token" });
              yield* drains.claimLease({ runId, owner: "worker-a", leaseMs: 60_000 });
              yield* drains.requestDiscard({ runId, requestedBy: "user_owner" });
              yield* drains.recordRecoveryAttempt({
                runId,
                error: "start failed",
                nextRecoveryAt: scheduled,
              });
            }),
          );
          const before = yield* read();
          yield* repo((drains) =>
            drains.markRetained({ runId, reason: "executor exited · again" }),
          );
          const after = yield* read();
          // Only the reason, what the observation reads and when it was made moved.
          expect({
            ...after,
            retainedReason: before.retainedReason,
            detail: before.detail,
            state: before.state,
            observedAt: before.observedAt,
            updatedAt: before.updatedAt,
          }).toEqual(before);
          expect(after).toMatchObject({
            state: "kept",
            detail: "not saved · retained · executor exited · again",
            retainedReason: "executor exited · again",
            retainedAt: first.retainedAt,
            nextRecoveryAt: scheduled,
            recoveryAttempts: 1,
            lastRecoveryError: "start failed",
            captureTokenSealed: "sealed-token",
            leaseOwner: "worker-a",
            discardRequestedBy: "user_owner",
            evidenceVersion: before.evidenceVersion,
          });
          expect(after.unsavedStatuses).toEqual(before.unsavedStatuses);
          expect(after.observedAt?.getTime()).toBeGreaterThanOrEqual(
            before.observedAt?.getTime() ?? 0,
          );
          // Scheduled an hour out, it is not due; the owner's request makes it due now, and it is
          // listed again like any other runtime's retained executor.
          const dueNow = () =>
            Effect.gen(function* () {
              return (yield* repo((drains) =>
                drains.listRetainedDue({ limit: 10, runIds: [runId] }),
              )).map((due) => due.runId);
            });
          expect(yield* dueNow()).toEqual([]);
          const requested = yield* repo((drains) => drains.requestRecovery(runId));
          expect(requested?.retainedAt).toEqual(first.retainedAt);
          expect(requested?.nextRecoveryAt?.getTime()).toBeLessThan(scheduled.getTime());
          expect(yield* dueNow()).toEqual([runId]);
          // The retention ends with the executor; nothing is left to recover, or to ask for. Its
          // writer says `stopped`, and a discard that is merely on the record does not change that.
          yield* repo((drains) =>
            drains.recordObservation({ runId, state: "stopped", detail: "removed" }),
          );
          expect(yield* read()).toMatchObject({
            state: "stopped",
            retainedAt: null,
            nextRecoveryAt: null,
            captureTokenSealed: null,
          });
          expect(yield* repo((drains) => drains.requestRecovery(runId))).toBeUndefined();
          expect(yield* dueNow()).toEqual([]);
        }),
    );

    it.effect("reads a completion attestation back through the ledger", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        const serviceLayer = Layer.mergeAll(
          WorkspaceCaptureDrainRepoLayer.layer,
          WorkspaceCaptureObservationRepoLayer.layer,
          WorkspaceCaptureDeletionRepoLayer.layer,
          WorkspaceCaptureRecoveryRepoLayer.layer,
        ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
        yield* Effect.gen(function* () {
          const drains = yield* CaptureLedger;
          yield* drains.attestCompletion({
            runId,
            executorId: "container-1",
            epoch: 3,
            captureN: 41,
            attestedBy: "user_owner",
          });
        }).pipe(Effect.provide(serviceLayer));
        const read = yield* worker(dbB, "worker-b").read(runId);
        expect(read.readable && read.entry?.completionAttested).toMatchObject({
          executorId: "container-1",
          epoch: 3,
          captureN: 41,
          by: "user_owner",
        });
      }),
    );

    it.effect(
      "keeps when each status was read and when a seal was made, and weighs them at consumption (review 4 #1)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const sealedAt = new Date(Date.now() - 60 * 60_000);
          const serviceLayer = Layer.mergeAll(
            WorkspaceCaptureDrainRepoLayer.layer,
            WorkspaceCaptureObservationRepoLayer.layer,
            WorkspaceCaptureDeletionRepoLayer.layer,
            WorkspaceCaptureRecoveryRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
          yield* Effect.gen(function* () {
            yield* (yield* CaptureLedger).attestCompletion({
              runId,
              executorId: "container-1",
              epoch: 1,
              captureN: 0,
              attestedBy: "user_owner",
              sealedAt,
            });
          }).pipe(Effect.provide(serviceLayer));
          // A drain reads the daemon AFTER the seal: its FINAL could not snapshot a changed path.
          yield* Effect.promise(() =>
            drain(runId, worker(dbA, "worker-a"), [
              captureStatus({ headN: 0, complete: false, incompleteReason: "snapshot-failed" }),
            ]),
          );
          const read = yield* worker(dbB, "worker-b").read(runId);
          const entry = read.readable ? read.entry : undefined;
          expect(entry?.completionAttested?.sealedAtMs).toBe(sealedAt.getTime());
          expect(entry?.lastAtMs).toBeGreaterThan(sealedAt.getTime());
          expect(
            attestedCompleteFor(entry, { runId, resourceId: "container-1", reference: null }),
          ).toBe(false);
        }),
    );

    // Review 6 #3/#5 (decision 18): a deletion is authorized only on the evidence version it was
    // decided on, with no observation in flight; a lapsed fence is resolved only by an observation
    // opened after it lapsed and recorded.
    it.effect("authorizes a deletion only on the current evidence, with nothing in flight", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        const ledger = worker(dbA, "worker-a");
        yield* ledger.recordStatus(runId, savedStatus(), Date.now());
        const version = () =>
          Effect.gen(function* () {
            const read = yield* ledger.read(runId);
            return read.readable ? (read.entry?.evidenceVersion ?? -1) : -1;
          });
        const decidedOn = yield* version();
        const authorize = () =>
          Effect.gen(function* () {
            return (yield* ledger.authorizeDeletion(runId, yield* version())).kind;
          });
        // Evidence changes after the decision was made: refused.
        yield* ledger.recordStatus(runId, savedStatus(), Date.now());
        expect((yield* ledger.authorizeDeletion(runId, decidedOn)).kind).toBe("changed");
        const held = yield* ledger.authorizeDeletion(runId, yield* version());
        expect(held.kind).toBe("authorized");
        // Given up (its runtime call was not made): observations are admitted again.
        if (held.kind === "authorized") {
          yield* ledger.releaseDeletion(runId, held.ticket);
        }

        // An observation that lapses at once, and is never resolved (its worker died).
        const lapsed = yield* ledger.openObservation(runId, 0);
        expect(lapsed).toBeDefined();
        expect(yield* authorize()).toBe("changed");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        // A later observation, opened after it lapsed and recorded, resolves it.
        const later = yield* ledger.openObservation(runId, 60_000);
        expect(yield* authorize()).toBe("changed");
        expect(yield* ledger.recordStatus(runId, savedStatus(), Date.now(), later)).toBe(true);
        const read = yield* ledger.read(runId);
        expect(read.readable ? read.entry?.observationsInFlight : -1).toBe(0);
        expect(yield* authorize()).toBe("authorized");
      }),
    );

    // Review 7 #5 (decision 21): authorizing a removal returned a boolean and committed, and an
    // observation opened after it was admitted and became current while the deleter went on to the
    // runtime call. The authorization now takes the removal as an owned durable transition.
    it.effect(
      "admits no observation once a removal is authorized; a status recorded anyway voids it",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "worker-a");
          const b = worker(dbB, "worker-b");
          yield* a.recordStatus(runId, savedStatus(), Date.now() - 1_000);
          const read = yield* a.read(runId);
          const version = read.readable ? (read.entry?.evidenceVersion ?? -1) : -1;
          const authorization = yield* a.authorizeDeletion(runId, version);
          expect(authorization.kind).toBe("authorized");
          if (authorization.kind !== "authorized") {
            return;
          }
          // Another worker's observation, asked after the authorization: refused, nothing is asked.
          expect(yield* b.openObservation(runId, 1_000)).toBeUndefined();
          // Another deleter: the removal is held.
          expect((yield* b.authorizeDeletion(runId, version)).kind).toBe("held");
          // Recovery does not start it under the removal.
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
          // Held and untouched: the deleter's re-check passes.
          expect(yield* a.confirmDeletion(runId, authorization.ticket)).toBe(true);
          // A status received anyway (asked without a fence): recorded, and the removal is voided.
          yield* b.recordStatus(
            runId,
            captureStatus({ complete: false, incompleteReason: "snapshot-failed", headN: 8 }),
            Date.now(),
          );
          expect(yield* a.confirmDeletion(runId, authorization.ticket)).toBe(false);
          const after = yield* a.read(runId);
          expect(after.readable && after.entry?.last?.complete).toBe(false);
          // Voided: observations are admitted again.
          expect(yield* b.openObservation(runId, 1_000)).toBeDefined();
        }),
    );

    // e2e 8 F9: an observation cut at a runtime's deadline held its 56 min fence, and the complete
    // FINAL the executor answered 40 min later could not be confirmed. Its request ended: it lapses
    // at once, and the next observation asked after it settles it.
    it.effect(
      "lets the next observation settle a fence whose request ended unrecorded (e2e 8 F9)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "worker-a");
          const b = worker(dbB, "worker-b");
          const version = () =>
            Effect.gen(function* () {
              const read = yield* b.read(runId);
              return read.readable ? (read.entry?.evidenceVersion ?? -1) : -1;
            });
          // The API's bound: 55 min, plus the margin.
          const cut = yield* a.openObservation(runId, 56 * 60_000);
          if (cut === undefined) {
            throw new Error("no fence");
          }
          yield* a.endObservation(runId, cut);
          // Ended, not resolved: nothing is removed on the evidence before it.
          expect((yield* b.authorizeDeletion(runId, yield* version())).kind).toBe("changed");
          const final = yield* b.openObservation(runId, 60_000);
          if (final === undefined) {
            throw new Error("no fence");
          }
          yield* b.recordStatus(runId, savedStatus(), Date.now(), final);
          const row = yield* b.read(runId);
          expect(row.readable ? row.entry?.observationsInFlight : -1).toBe(0);
          expect((yield* b.authorizeDeletion(runId, yield* version())).kind).toBe("authorized");
        }),
    );

    it.effect(
      "still honours a fence while its request can be answered, and one asked before it ended",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "worker-a");
          const b = worker(dbB, "worker-b");
          const inFlight = yield* a.openObservation(runId, 56 * 60_000);
          const before = yield* b.openObservation(runId, 60_000);
          if (inFlight === undefined || before === undefined) {
            throw new Error("no fence");
          }
          // A later answer does not settle a fence whose request is still out.
          const later = yield* b.openObservation(runId, 60_000);
          if (later === undefined) {
            throw new Error("no fence");
          }
          yield* b.recordStatus(runId, savedStatus(), Date.now(), later);
          const fences = () =>
            Effect.gen(function* () {
              const read = yield* b.read(runId);
              return read.readable ? read.entry?.observationsInFlight : -1;
            });
          expect(yield* fences()).toBe(2);
          // It ends now; `before` was asked before that, so its answer does not settle it.
          yield* a.endObservation(runId, inFlight);
          yield* b.recordStatus(runId, savedStatus(), Date.now(), before);
          expect(yield* fences()).toBe(1);
          // Ending a fence already resolved writes nothing back.
          yield* b.endObservation(runId, before);
          expect(yield* fences()).toBe(1);
        }),
    );

    it.effect(
      "admits nothing once the removal completed: no observation, no recovery, no second removal",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "worker-a");
          const b = worker(dbB, "worker-b");
          yield* a.recordStatus(runId, savedStatus(), Date.now() - 1_000);
          const read = yield* a.read(runId);
          const version = read.readable ? (read.entry?.evidenceVersion ?? -1) : -1;
          const authorization = yield* a.authorizeDeletion(runId, version);
          if (authorization.kind !== "authorized") {
            throw new Error(`expected an authorized removal, got ${authorization.kind}`);
          }
          expect(yield* a.confirmDeletion(runId, authorization.ticket)).toBe(true);
          yield* a.completeDeletion(runId, authorization.ticket);
          expect(yield* b.openObservation(runId, 1_000)).toBeUndefined();
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleted");
          const again = yield* b.read(runId);
          const current = again.readable ? (again.entry?.evidenceVersion ?? -1) : -1;
          expect((yield* b.authorizeDeletion(runId, current)).kind).toBe("deleted");
        }),
    );

    it.effect("voids a removal whose hold lapsed (its deleter died) by what it admits", () =>
      Effect.gen(function* () {
        const runId = yield* newRun();
        const repo = <A, E>(use: (drains: CaptureLedger) => Effect.Effect<A, E>) =>
          Effect.gen(function* () {
            return yield* use(yield* CaptureLedger);
          }).pipe(
            Effect.provide(
              Layer.mergeAll(
                WorkspaceCaptureDrainRepoLayer.layer,
                WorkspaceCaptureObservationRepoLayer.layer,
                WorkspaceCaptureDeletionRepoLayer.layer,
                WorkspaceCaptureRecoveryRepoLayer.layer,
              ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
            ),
          );
        const deleter = randomUUID();
        const lapsingRemoval = () =>
          Effect.gen(function* () {
            const row = yield* repo((drains) => drains.getByRunId(runId));
            return yield* repo((drains) =>
              drains.authorizeDeletion({
                runId,
                evidenceVersion: row?.evidenceVersion ?? 0,
                token: deleter,
                leaseMs: 1,
              }),
            );
          });
        yield* repo((drains) => drains.recordObservation({ runId, state: "kept", detail: null }));
        expect(yield* lapsingRemoval()).toBe("authorized");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        // Lapsed: an observation is admitted and voids it; its deleter's re-check fails.
        expect(
          yield* repo((drains) =>
            drains.openObservation({ runId, token: randomUUID(), ttlMs: 60_000 }),
          ),
        ).toHaveProperty("openedAt");
        expect(
          yield* repo((drains) => drains.confirmDeletion({ runId, token: deleter, leaseMs: 1 })),
        ).toBe(false);
        // Recovery admission voids a lapsed removal too.
        const fenceless = yield* repo((drains) => drains.getByRunId(runId));
        yield* repo((drains) =>
          drains.closeObservation({
            runId,
            token: Object.keys(fenceless?.observationFences ?? {})[0] ?? "",
          }),
        );
        expect(yield* lapsingRemoval()).toBe("authorized");
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
        yield* repo((drains) => drains.markRetained({ runId, reason: "test" }));
        const recoveryToken = randomUUID();
        expect(
          yield* repo((drains) =>
            drains.claimRecovery({ runId, token: recoveryToken, leaseMs: 60_000 }),
          ),
        ).toBe(true);
        expect(yield* repo((drains) => drains.admitRecovery({ runId, recoveryToken }))).toBe(
          "admitted",
        );
        expect((yield* repo((drains) => drains.getByRunId(runId)))?.deletionState).toBeNull();
      }),
    );

    // Review 8 #7: the removal's hold lapsed while the runtime call it authorized was still out
    // (its renewals failed, or its worker is cut off), and the database then admitted observations
    // and recovery as though nothing were being removed; the old call still removed the executor.
    // A removal the runtime was asked to make stays exclusionary until its outcome is known.
    it.effect(
      "keeps an issued removal exclusionary past its hold while the runtime call runs (review 8 #7)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          // A 200 ms hold: renewals (every 30 s) never land before it lapses.
          const a = captureDrainLedgerOn(dbA, {
            owner: "worker-a",
            leaseMs: 60_000,
            deletionHoldMs: 200,
          });
          const b = worker(dbB, "worker-b");
          yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now() - 1_000);
          const version = () =>
            Effect.gen(function* () {
              const read = yield* b.read(runId);
              return read.readable ? (read.entry?.evidenceVersion ?? -1) : -1;
            });
          const authorization = yield* a.authorizeDeletion(runId, yield* version());
          if (authorization.kind !== "authorized") {
            throw new Error(`expected an authorized removal, got ${authorization.kind}`);
          }
          let issued = false;
          const issuedYet = () => issued;
          let finish!: () => void;
          const provider = new Promise<void>((resolve) => {
            finish = resolve;
          });
          const deleting = Effect.runPromise(
            removeUnderDeletion({
              ledger: a,
              runId,
              ticket: authorization.ticket,
              remove: Effect.promise(async () => {
                issued = true;
                await provider;
              }),
            }),
          );
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline && !issuedYet()) {
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          }
          expect(issued).toBe(true);
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 400)));
          // Past the hold, the runtime call still out: nothing is admitted.
          expect(yield* b.openObservation(runId, 1_000)).toBeUndefined();
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
          expect((yield* b.authorizeDeletion(runId, yield* version())).kind).not.toBe("authorized");
          finish();
          expect(yield* Effect.promise(() => deleting)).toMatchObject({ removed: true });
          const after = yield* b.read(runId);
          expect(after.readable && after.entry?.last?.headN).toBe(7);
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleted");
        }),
    );

    it.effect(
      "settles an issued removal whose issuer died from what the runtime says (review 8 #7)",
      () =>
        Effect.gen(function* () {
          const repo = <A, E>(use: (drains: CaptureLedger) => Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              return yield* use(yield* CaptureLedger);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  WorkspaceCaptureDrainRepoLayer.layer,
                  WorkspaceCaptureObservationRepoLayer.layer,
                  WorkspaceCaptureDeletionRepoLayer.layer,
                  WorkspaceCaptureRecoveryRepoLayer.layer,
                ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
              ),
            );
          const a = worker(dbA, "worker-a");
          // A removal authorized on saved/head 7 and issued, whose issuer's hold lapses at once.
          const issuedAndLapsed = () =>
            Effect.gen(function* () {
              const runId = yield* newRun();
              yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
              const row = yield* repo((drains) => drains.getByRunId(runId));
              const token = randomUUID();
              expect(
                yield* repo((drains) =>
                  drains.authorizeDeletion({
                    runId,
                    evidenceVersion: row?.evidenceVersion ?? 0,
                    token,
                    leaseMs: 60_000,
                  }),
                ),
              ).toBe("authorized");
              expect(
                yield* repo((drains) => drains.issueDeletion({ runId, token, leaseMs: 1 })),
              ).toBe(true);
              yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
              return { runId, token };
            });
          const state = (runId: string) =>
            Effect.gen(function* () {
              return (yield* repo((drains) => drains.getByRunId(runId)))?.deletionState;
            });
          const reconcile = (runId: string, runtime: "gone" | "present", fenceMs?: number) =>
            repo((drains) =>
              drains.reconcileIssuedDeletion({
                runId,
                runtime,
                token: randomUUID(),
                leaseMs: 60_000,
                ...(fenceMs === undefined ? {} : { fenceMs }),
              }),
            );

          // Lapsed and issued: still exclusionary.
          const gone = yield* issuedAndLapsed();
          expect(
            yield* repo((drains) =>
              drains.openObservation({ runId: gone.runId, token: randomUUID(), ttlMs: 1_000 }),
            ),
          ).toEqual({ refused: "deleting" });
          expect(
            yield* repo((drains) =>
              drains.admitRecovery({ runId: gone.runId, recoveryToken: "no-claim" }),
            ),
          ).toBe("deleting");
          const goneRow = yield* repo((drains) => drains.getByRunId(gone.runId));
          expect(
            yield* repo((drains) =>
              drains.authorizeDeletion({
                runId: gone.runId,
                evidenceVersion: goneRow?.evidenceVersion ?? 0,
                token: randomUUID(),
                leaseMs: 60_000,
              }),
            ),
          ).toBe("unresolved");
          // The runtime no longer has it: deleted.
          expect(yield* reconcile(gone.runId, "gone")).toBe("deleted");
          expect(yield* state(gone.runId)).toBe("deleted");
          // Settled once: a pass that read it as issued before that, and settles it now, is told it was
          // recorded removed already, whatever the runtime says. Nothing is settled a second time.
          expect(yield* reconcile(gone.runId, "gone")).toBe("already-deleted");
          expect(yield* reconcile(gone.runId, "present")).toBe("already-deleted");
          expect(yield* state(gone.runId)).toBe("deleted");

          // Still there, evidence unchanged: taken over, still issued, the old issuer's hold gone.
          const present = yield* issuedAndLapsed();
          expect(yield* reconcile(present.runId, "present")).toBe("reissue");
          expect(yield* state(present.runId)).toBe("deleting-issued");
          expect(
            yield* repo((drains) =>
              drains.confirmDeletion({
                runId: present.runId,
                token: present.token,
                leaseMs: 60_000,
              }),
            ),
          ).toBe(false);
          yield* repo((drains) =>
            drains.releaseDeletion({ runId: present.runId, token: present.token }),
          );
          expect(yield* state(present.runId)).toBe("deleting-issued");
          // Held again by its new holder: nothing to settle now.
          expect(yield* reconcile(present.runId, "present")).toBe("held");

          // Still there, evidence changed since (a status recorded without a fence): kept as evidence,
          // never voiding the issued removal; settled by giving it up, and observations resume.
          const changed = yield* issuedAndLapsed();
          yield* a.recordStatus(
            changed.runId,
            captureStatus({ complete: false, incompleteReason: "snapshot-failed", headN: 8 }),
            Date.now(),
          );
          expect(yield* state(changed.runId)).toBe("deleting-issued");
          // Review 9 #5: present proves only that the request has not finished. It stays issued and
          // exclusionary while the request may still act — with no bound from the runtime, or before
          // the runtime's bound has passed since it was issued.
          expect(yield* reconcile(changed.runId, "present")).toBe("outstanding");
          expect(yield* reconcile(changed.runId, "present", 60 * 60_000)).toBe("outstanding");
          expect(yield* state(changed.runId)).toBe("deleting-issued");
          expect(
            yield* repo((drains) =>
              drains.openObservation({ runId: changed.runId, token: randomUUID(), ttlMs: 1_000 }),
            ),
          ).toEqual({ refused: "deleting" });
          expect(
            yield* repo((drains) =>
              drains.admitRecovery({ runId: changed.runId, recoveryToken: "no-claim" }),
            ),
          ).toBe("deleting");
          // Past the runtime's bound on the request since it was issued: it can no longer act; given
          // up, and observations resume.
          expect(yield* reconcile(changed.runId, "present", 10)).toBe("released");
          expect(yield* state(changed.runId)).toBeNull();
          expect(
            yield* repo((drains) =>
              drains.openObservation({ runId: changed.runId, token: randomUUID(), ttlMs: 1_000 }),
            ),
          ).toHaveProperty("openedAt");
        }),
    );

    it.effect(
      "keeps a removal issued when its runtime call failed with an outcome nobody knows (review 9 #5)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const ledger = worker(dbA, "review9-deletion");
          yield* ledger.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
          const read = yield* ledger.read(runId);
          const authorized = yield* ledger.authorizeDeletion(
            runId,
            read.readable ? (read.entry?.evidenceVersion ?? 0) : -1,
          );
          if (authorized.kind !== "authorized") {
            throw new Error(authorized.kind);
          }
          const exit = yield* removeUnderDeletion({
            ledger,
            runId,
            ticket: authorized.ticket,
            remove: Effect.tryPromise(async () => {
              throw new Error("socket closed after TerminateMicrovm was sent");
            }),
          }).pipe(Effect.exit);
          expect(Exit.isFailure(exit)).toBe(true);
          const after = yield* ledger.read(runId);
          expect(after.readable && after.entry?.removalIssued).toBe(true);
          expect(yield* ledger.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
          expect(yield* ledger.openObservation(runId, 1_000)).toBeUndefined();
          // Its hold ended with the call: settled from the runtime at once.
          expect((yield* ledger.reconcileIssuedDeletion(runId, "gone")).kind).toBe("deleted");
        }),
    );

    it.effect(
      "keeps an unsaved answer no later one covers, so a delayed older answer cannot revive a seal (review 9 #4)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const repo = <A, E>(use: (drains: CaptureLedger) => Effect.Effect<A, E>) =>
            Effect.gen(function* () {
              return yield* use(yield* CaptureLedger);
            }).pipe(
              Effect.provide(
                Layer.mergeAll(
                  WorkspaceCaptureDrainRepoLayer.layer,
                  WorkspaceCaptureObservationRepoLayer.layer,
                  WorkspaceCaptureDeletionRepoLayer.layer,
                  WorkspaceCaptureRecoveryRepoLayer.layer,
                ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
              ),
            );
          const ledger = worker(dbA, "review9-evidence");
          const originA = {
            epoch: 1,
            launch: "launch9",
            bootId: "boot-A",
            bootGeneration: 1,
            observation: 100,
            headN: 7,
          };
          yield* repo((drains) =>
            drains.attestCompletion({
              runId,
              executorId: runId,
              epoch: 1,
              captureN: 7,
              origin: originA,
              attestedBy: "control plane",
            }),
          );
          // Four requests sent before any answer was recorded: the order they are received in orders
          // nothing.
          const oldA = yield* ledger.openObservation(runId, 60_000);
          const savedA = yield* ledger.openObservation(runId, 60_000);
          const failedB = yield* ledger.openObservation(runId, 60_000);
          const lateSavedA = yield* ledger.openObservation(runId, 60_000);
          if (
            oldA === undefined ||
            savedA === undefined ||
            failedB === undefined ||
            lateSavedA === undefined
          ) {
            throw new Error("no observation could be opened");
          }
          yield* ledger.recordStatus(
            runId,
            savedStatus({ epoch: 1, headN: 7, origin: originA }),
            Date.now(),
            savedA,
          );
          // A recovery boot whose generation could not be persisted (0): incomparable with boot A.
          yield* ledger.recordStatus(
            runId,
            captureStatus({
              epoch: 1,
              headN: 7,
              complete: false,
              incompleteReason: "snapshot-failed",
              origin: { ...originA, bootId: "boot-B", bootGeneration: 0, observation: 1 },
            }),
            Date.now(),
            failedB,
          );
          const blocked = yield* ledger.read(runId);
          if (!blocked.readable) {
            throw new Error("unreadable");
          }
          expect(
            attestedCompleteFor(blocked.entry, { runId, resourceId: null, reference: null }),
          ).toBe(false);
          // Boot A's older, pre-seal answer arrives last. It is incomparable with boot B's failure and
          // must not erase it.
          yield* ledger.recordStatus(
            runId,
            captureStatus({
              epoch: 1,
              headN: 7,
              complete: false,
              incompleteReason: "sealing",
              origin: { ...originA, observation: 90 },
            }),
            Date.now(),
            oldA,
          );
          const after = yield* ledger.read(runId);
          if (!after.readable) {
            throw new Error("unreadable");
          }
          expect(
            attestedCompleteFor(after.entry, { runId, resourceId: null, reference: null }),
          ).toBe(false);
          expect(observedComplete(after.entry)).toBe(false);
          expect(after.entry?.unsaved?.map((status) => status.origin?.bootId).toSorted()).toEqual([
            "boot-A",
            "boot-B",
          ]);

          // Boot A's next answer, complete, asked for before boot B's failure was recorded: it covers
          // boot A's older answer, not boot B's. Still not saved, though the latest answer is complete.
          yield* ledger.recordStatus(
            runId,
            savedStatus({ epoch: 1, headN: 7, origin: { ...originA, observation: 101 } }),
            Date.now(),
            lateSavedA,
          );
          const partly = yield* ledger.read(runId);
          if (!partly.readable) {
            throw new Error("unreadable");
          }
          expect(partly.entry?.observationsInFlight).toBe(0);
          expect(partly.entry?.last?.complete).toBe(true);
          expect(partly.entry?.unsaved?.map((status) => status.origin?.bootId)).toEqual(["boot-B"]);
          expect(observedComplete(partly.entry)).toBe(false);
          expect(
            attestedCompleteFor(partly.entry, { runId, resourceId: null, reference: null }),
          ).toBe(false);
          // Only an answer asked for after both were recorded covers them all.
          const fresh = yield* ledger.openObservation(runId, 60_000);
          if (fresh === undefined) {
            throw new Error("no observation could be opened");
          }
          yield* ledger.recordStatus(
            runId,
            savedStatus({
              epoch: 1,
              headN: 7,
              origin: { ...originA, bootId: "boot-C", bootGeneration: 0, observation: 1 },
            }),
            Date.now(),
            fresh,
          );
          const saved = yield* ledger.read(runId);
          if (!saved.readable) {
            throw new Error("unreadable");
          }
          expect(saved.entry?.unsaved ?? []).toEqual([]);
          expect(observedComplete(saved.entry)).toBe(true);
        }),
    );

    it.effect(
      "lists the soonest-ending retained executor first and holds one recovery attempt per executor (review 9 #8)",
      () =>
        Effect.gen(function* () {
          const serviceLayer = Layer.mergeAll(
            WorkspaceCaptureDrainRepoLayer.layer,
            WorkspaceCaptureObservationRepoLayer.layer,
            WorkspaceCaptureDeletionRepoLayer.layer,
            WorkspaceCaptureRecoveryRepoLayer.layer,
            WorkspaceRuntimeInstanceRepoLayer.layer,
            WorkspaceRuntimeLaunchRepoLayer.layer,
            WorkspaceRuntimeRemainsRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA)));
          const run = <A, E>(
            effect: Effect.Effect<
              A,
              E,
              | WorkspaceCaptureDrainRepo
              | WorkspaceCaptureObservationRepo
              | WorkspaceCaptureDeletionRepo
              | WorkspaceCaptureRecoveryRepo
              | WorkspaceRuntimeInstanceRepo
              | WorkspaceRuntimeLaunchRepo
              | WorkspaceRuntimeRemainsRepo
            >,
          ) => effect.pipe(Effect.provide(serviceLayer));
          const older = yield* newRun();
          const urgent = yield* newRun();
          const ledgerA = worker(dbA, "recovery-a");
          const ledgerB = worker(dbB, "recovery-b");
          // Retained in backoff order: the older one first, its runtime ending in an hour; the urgent
          // one's in a minute.
          for (const [runId, endsInMs] of [
            [older, 60 * 60_000],
            [urgent, 60_000],
          ] as const) {
            yield* run(
              Effect.gen(function* () {
                yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
                  runId,
                  status: "failed",
                  adapter: "microvm",
                  resourceId: runId,
                  reference: runId,
                  runtimeDeadlineAt: new Date(Date.now() + endsInMs),
                  sourceKind: "capture",
                });
              }),
            );
            yield* ledgerA.markRetained(runId, "executor exited · exit 75");
          }
          const listed = () =>
            Effect.gen(function* () {
              return (yield* run(
                Effect.gen(function* () {
                  return yield* (yield* CaptureLedger).listRetainedDue({
                    limit: 1_000,
                    runIds: [older, urgent],
                  });
                }),
              )).map((row) => row.runId);
            });
          expect(yield* listed()).toEqual([urgent, older]);
          // One attempt at a time, across workers: the second claim is refused, and a claimed executor
          // is not listed due.
          const claim = yield* ledgerA.claimRecovery(urgent, 60_000);
          expect(claim).toBeDefined();
          expect(yield* ledgerB.claimRecovery(urgent, 60_000)).toBeUndefined();
          expect(yield* listed()).toEqual([older]);
          if (claim === undefined) {
            throw new Error("not claimed");
          }
          // Another worker's release does nothing; the holder's frees it.
          yield* ledgerB.releaseRecovery(urgent, { token: "not-the-holder" });
          expect(yield* ledgerB.claimRecovery(urgent, 60_000)).toBeUndefined();
          yield* ledgerA.releaseRecovery(urgent, claim);
          expect(yield* listed()).toEqual([urgent, older]);
          // A claim whose holder died lapses and is taken over.
          expect(yield* ledgerA.claimRecovery(older, 1)).toBeDefined();
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          expect(yield* ledgerB.claimRecovery(older, 60_000)).toBeDefined();
        }),
    );

    // Review 10 #4 (decision 31), the reviewer's race on two database clients: a removal taken over
    // to be issued again while its evidence stood; an answer asked for before it (its fence long
    // lapsed) is published after the takeover and says the work is not saved. The repeat call is
    // refused; the earlier request stays issued and exclusionary.
    it.effect(
      "sends no repeat removal on evidence that moved after the reissue was handed out (review 10 #4)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "reissue-a");
          const b = worker(dbB, "reissue-b");
          const old = yield* a.openObservation(runId, 1);
          if (old === undefined) throw new Error("old fence");
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
          const fresh = yield* b.openObservation(runId, 60_000);
          if (fresh === undefined) throw new Error("fresh fence");
          yield* b.recordStatus(runId, savedStatus({ headN: 7 }), Date.now(), fresh);
          const saved = yield* b.read(runId);
          if (!saved.readable) throw new Error("unreadable");
          expect(saved.entry?.observationsInFlight).toBe(0);
          const first = yield* a.authorizeDeletion(runId, saved.entry?.evidenceVersion ?? 0);
          if (first.kind !== "authorized") throw new Error(first.kind);
          expect(yield* a.issueDeletion(runId, first.ticket)).toBe(true);
          yield* a.lapseIssuedDeletion(runId, first.ticket);
          const again = yield* b.reconcileIssuedDeletion(runId, "present");
          if (again.kind !== "reissue") throw new Error(again.kind);
          // The earlier read's answer is published now: head 8, not saved.
          yield* a.recordStatus(
            runId,
            captureStatus({ headN: 8, complete: false, incompleteReason: "changed" }),
            Date.now(),
            old,
          );
          const unsaved = yield* b.read(runId);
          expect(unsaved.readable && observedComplete(unsaved.entry)).toBe(false);
          let called = false;
          const removed = yield* removeUnderDeletion({
            ledger: b,
            runId,
            ticket: again.ticket,
            remove: Effect.sync(() => {
              called = true;
              return "removed";
            }),
          });
          expect(removed).toEqual({ removed: false });
          expect(called).toBe(false);
          // The request already out may still act: issued, exclusionary, its hold ended so it is
          // settled from the runtime — outstanding while the runtime's bound has not passed.
          const after = yield* b.read(runId);
          expect(after.readable && after.entry?.removalIssued).toBe(true);
          expect(after.readable && after.entry?.last?.headN).toBe(8);
          expect(yield* b.openObservation(runId, 1_000)).toBeUndefined();
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
          expect(yield* a.reconcileIssuedDeletion(runId, "present", 60 * 60_000)).toEqual({
            kind: "outstanding",
          });
        }),
    );

    // Review 10 residual 2: on two workers, a recovery admitted under its live claim keeps the other
    // worker's removal off until the claim ends; the attempt removes under its own claim.
    it.effect(
      "refuses another worker's removal while an admitted recovery holds its claim (review 10 residual 2)",
      () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "recovery-a");
          const b = worker(dbB, "deleter-b");
          yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
          expect(yield* a.markRetained(runId, "test")).toBe(true);
          const lapsing = yield* a.claimRecovery(runId, 1);
          if (lapsing === undefined) throw new Error("not claimed");
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
          expect(yield* a.admitRecovery(runId, lapsing)).toBe("unclaimed");
          const claim = yield* a.claimRecovery(runId, 60_000);
          if (claim === undefined) throw new Error("not claimed");
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("unclaimed");
          expect(yield* a.admitRecovery(runId, claim)).toBe("admitted");
          const version = () =>
            Effect.gen(function* () {
              const read = yield* b.read(runId);
              return read.readable ? (read.entry?.evidenceVersion ?? 0) : -1;
            });
          expect(yield* b.authorizeDeletion(runId, yield* version())).toEqual({
            kind: "recovering",
          });
          const own = yield* a.authorizeDeletion(runId, yield* version(), claim);
          expect(own.kind).toBe("authorized");
          if (own.kind !== "authorized") throw new Error(own.kind);
          yield* a.releaseDeletion(runId, own.ticket);
          yield* a.releaseRecovery(runId, claim);
          expect((yield* b.authorizeDeletion(runId, yield* version())).kind).toBe("authorized");
        }),
    );

    // Review 10, decision 32: a rolling deploy runs a sealant process from before the current
    // invariants beside current ones, on the current schema. The old writer here is the ninth
    // review's repository, verbatim (`@sealant/db/testing/review9-capture-drains`); the database
    // keeps the invariants for it.
    describe("a writer from before the invariants, on the current schema (rolling deploy)", () => {
      const withOld = <A>(
        use: (drains: review9.WorkspaceCaptureDrainRepoService) => Effect.Effect<A, unknown>,
      ) =>
        Effect.gen(function* () {
          return yield* use(yield* review9.WorkspaceCaptureDrainRepo);
        }).pipe(Effect.provide(review9.layer.pipe(Layer.provide(Layer.succeed(SealantDB, dbB)))));
      const current = <A, E>(use: (drains: CaptureLedger) => Effect.Effect<A, E>) =>
        Effect.gen(function* () {
          return yield* use(yield* CaptureLedger);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              WorkspaceCaptureDrainRepoLayer.layer,
              WorkspaceCaptureObservationRepoLayer.layer,
              WorkspaceCaptureDeletionRepoLayer.layer,
              WorkspaceCaptureRecoveryRepoLayer.layer,
            ).pipe(Layer.provide(Layer.succeed(SealantDB, dbA))),
          ),
        );
      const row = (runId: string) => current((drains) => drains.getByRunId(runId));
      const origin = {
        epoch: 1,
        launch: "rolling",
        bootId: "A",
        bootGeneration: 1,
        observation: 100,
        headN: 7,
      };

      // The reviewer's sequence: complete A100 recorded by a current worker; an old worker records
      // the old seal, then an incomparable failure from boot B (the seal no longer stands), then a
      // delayed failure A90 through an older fence, which replaces B as the latest status.
      it.effect(
        "keeps an unsaved answer an old writer replaces: its old seal never stands again",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const ledger = worker(dbA, "current-reader");
            const oldA = yield* ledger.openObservation(runId, 60_000);
            const savedA = yield* ledger.openObservation(runId, 60_000);
            const failedB = yield* ledger.openObservation(runId, 60_000);
            // Asked before the old writer recorded B: its answer, when it comes, cannot cover B.
            const lateSave = yield* ledger.openObservation(runId, 60_000);
            if (
              oldA === undefined ||
              savedA === undefined ||
              failedB === undefined ||
              lateSave === undefined
            ) {
              throw new Error("fences");
            }
            yield* ledger.recordStatus(
              runId,
              savedStatus({ headN: 7, origin }),
              Date.now(),
              savedA,
            );
            yield* withOld((repo) =>
              repo.attestCompletion({
                runId,
                executorId: runId,
                epoch: 1,
                captureN: 7,
                origin,
                attestedBy: "store",
              }),
            );
            yield* withOld((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(
                  captureStatus({
                    headN: 7,
                    complete: false,
                    incompleteReason: "snapshot-failed",
                    origin: { ...origin, bootId: "B", bootGeneration: 0, observation: 1 },
                  }),
                ),
                observedAt: new Date(),
                fence: failedB.token,
              }),
            );
            const blocked = yield* ledger.read(runId);
            expect(
              blocked.readable && attestedCompleteFor(blocked.entry, rollingExecutor(runId)),
            ).toBe(false);
            yield* withOld((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(
                  captureStatus({
                    headN: 7,
                    complete: false,
                    incompleteReason: "changed",
                    origin: { ...origin, observation: 90 },
                  }),
                ),
                observedAt: new Date(),
                fence: oldA.token,
              }),
            );
            const after = yield* ledger.read(runId);
            if (!after.readable) throw new Error("unreadable");
            expect(attestedCompleteFor(after.entry, rollingExecutor(runId))).toBe(false);
            expect(observedComplete(after.entry)).toBe(false);
            // Both unsaved answers stay on record: B, which the old writer replaced, and A90.
            expect(after.entry?.unsaved?.map((status) => status.origin?.bootId).toSorted()).toEqual(
              ["A", "B"],
            );
            // A current save of boot A, asked before B was recorded, covers A90 and never B.
            yield* ledger.recordStatus(
              runId,
              savedStatus({ headN: 7, origin: { ...origin, observation: 120 } }),
              Date.now(),
              lateSave,
            );
            const covered = yield* ledger.read(runId);
            expect(
              covered.readable && covered.entry?.unsaved?.map((status) => status.origin?.bootId),
            ).toEqual(["B"]);
            expect(covered.readable && observedComplete(covered.entry)).toBe(false);
          }),
      );

      /** A removal an old writer authorized on saved evidence and issued; `leaseMs` its hold. */
      const oldIssued = (leaseMs: number) =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          yield* worker(dbA, "saver").recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
          const version = (yield* row(runId))?.evidenceVersion ?? 0;
          const token = randomUUID();
          expect(
            yield* withOld((repo) =>
              repo.authorizeDeletion({ runId, evidenceVersion: version, token, leaseMs }),
            ),
          ).toBe("authorized");
          expect(yield* withOld((repo) => repo.issueDeletion({ runId, token, leaseMs }))).toBe(
            true,
          );
          return { runId, token };
        });

      it.effect("keeps an issued removal an old writer gives up: only its outcome ends it", () =>
        Effect.gen(function* () {
          const { runId, token } = yield* oldIssued(60_000);
          // Its issue instant is recorded for it (the runtime's bound runs from it).
          expect((yield* row(runId))?.deletionIssuedAt).toBeInstanceOf(Date);
          // The old writer's call failed with a lost reply: it releases the removal it issued.
          yield* withOld((repo) => repo.releaseDeletion({ runId, token }));
          const kept = yield* row(runId);
          expect(kept?.deletionState).toBe("deleting-issued");
          // Its hold ended with it, so it is settled from the runtime at once.
          expect(kept?.deletionExpiresAt?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now());
          const b = worker(dbA, "current");
          expect(yield* b.openObservation(runId, 1_000)).toBeUndefined();
          expect(yield* b.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
          // New evidence arrives; the old writer settles the removal as released (it predates
          // outstanding removals). It stays issued: outstanding for the current worker.
          yield* b.recordStatus(
            runId,
            captureStatus({ headN: 8, complete: false, incompleteReason: "changed" }),
            Date.now(),
          );
          expect(
            yield* withOld((repo) =>
              repo.reconcileIssuedDeletion({
                runId,
                runtime: "present",
                token: randomUUID(),
                leaseMs: 60_000,
              }),
            ),
          ).toBe("released");
          expect((yield* row(runId))?.deletionState).toBe("deleting-issued");
          expect(yield* b.reconcileIssuedDeletion(runId, "present", 60 * 60_000)).toEqual({
            kind: "outstanding",
          });
          // Its outcome ends it: the runtime no longer has the executor.
          expect(yield* b.reconcileIssuedDeletion(runId, "gone")).toEqual({
            kind: "deleted",
          });
        }),
      );

      it.effect(
        "refuses an old writer's repeat removal request on evidence that moved (review 10 #4)",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const b = worker(dbA, "current");
            const stale = yield* b.openObservation(runId, 1);
            if (stale === undefined) throw new Error("fence");
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 10)));
            const fresh = yield* b.openObservation(runId, 60_000);
            if (fresh === undefined) throw new Error("fence");
            yield* b.recordStatus(runId, savedStatus({ headN: 7 }), Date.now(), fresh);
            const version = (yield* row(runId))?.evidenceVersion ?? 0;
            const first = randomUUID();
            expect(
              yield* withOld((repo) =>
                repo.authorizeDeletion({
                  runId,
                  evidenceVersion: version,
                  token: first,
                  leaseMs: 1,
                }),
              ),
            ).toBe("authorized");
            expect(
              yield* withOld((repo) => repo.issueDeletion({ runId, token: first, leaseMs: 1 })),
            ).toBe(true);
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
            // Its hold lapsed; the evidence still stands: the old writer takes it over to issue again.
            const again = randomUUID();
            expect(
              yield* withOld((repo) =>
                repo.reconcileIssuedDeletion({
                  runId,
                  runtime: "present",
                  token: again,
                  leaseMs: 60_000,
                }),
              ),
            ).toBe("reissue");
            // The earlier read's answer is published now: not saved.
            yield* b.recordStatus(
              runId,
              captureStatus({ headN: 8, complete: false, incompleteReason: "changed" }),
              Date.now(),
              stale,
            );
            const repeat = yield* Effect.exit(
              Effect.gen(function* () {
                return yield* (yield* review9.WorkspaceCaptureDrainRepo).issueDeletion({
                  runId,
                  token: again,
                  leaseMs: 60_000,
                });
              }).pipe(
                Effect.provide(review9.layer.pipe(Layer.provide(Layer.succeed(SealantDB, dbB)))),
              ),
            );
            expect(Exit.isFailure(repeat)).toBe(true);
            expect((yield* row(runId))?.deletionState).toBe("deleting-issued");
          }),
      );

      // Review 11 #3 (decision 34): each request of a removal has its own outcome. A request sent
      // again and refused settles that request alone; an earlier one whose outcome is unknown keeps
      // the removal issued and exclusionary until the runtime no longer has the executor or the
      // runtime's bound on that earlier request has passed.
      it.effect(
        "settles a refused request sent again on its own: an earlier unknown one keeps the removal (review 11 #3)",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const a = worker(dbA, "deleter");
            yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
            const authorized = yield* a.authorizeDeletion(
              runId,
              (yield* row(runId))?.evidenceVersion ?? 0,
            );
            if (authorized.kind !== "authorized") throw new Error(authorized.kind);
            // The first request's reply is lost: its outcome is unknown.
            const lost = yield* Effect.exit(
              removeUnderDeletion({
                ledger: a,
                runId,
                ticket: authorized.ticket,
                remove: Effect.fail(new Error("socket hang up")),
              }),
            );
            expect(Exit.isFailure(lost)).toBe(true);
            const repeat = yield* a.reconcileIssuedDeletion(runId, "present", 60 * 60_000);
            if (repeat.kind !== "reissue") throw new Error(repeat.kind);
            // The request sent again is refused: definitive for it, and for it alone.
            const refused = yield* Effect.exit(
              removeUnderDeletion({
                ledger: a,
                runId,
                ticket: repeat.ticket,
                remove: Effect.fail(removalRefused(new Error("ConflictException"))),
              }),
            );
            expect(Exit.isFailure(refused)).toBe(true);
            const kept = yield* row(runId);
            expect(kept?.deletionState).toBe("deleting-issued");
            expect(kept?.deletionRequests.map((request) => request.outcome)).toEqual([
              "unknown",
              "refused",
            ]);
            expect(yield* a.openObservation(runId, 1_000)).toBeUndefined();
            expect(yield* a.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
            // The evidence moves: nothing more is sent, and the earlier request stays outstanding
            // until the runtime's bound on it has passed, then the removal is given up.
            yield* a.recordStatus(
              runId,
              captureStatus({ headN: 8, complete: false, incompleteReason: "changed" }),
              Date.now(),
            );
            expect(yield* a.reconcileIssuedDeletion(runId, "present", 60 * 60_000)).toEqual({
              kind: "outstanding",
            });
            expect(yield* a.reconcileIssuedDeletion(runId, "present", 0)).toEqual({
              kind: "released",
            });
            expect((yield* row(runId))?.deletionState).toBeNull();
            // The request of unknown outcome is past the runtime's bound: recorded as fenced.
            expect((yield* row(runId))?.deletionRequests.map((request) => request.outcome)).toEqual(
              ["fenced", "refused"],
            );
          }),
      );

      it.effect(
        "records an old writer's removal request, so a current refusal of a later one keeps it (review 11 #3)",
        () =>
          Effect.gen(function* () {
            const { runId, token } = yield* oldIssued(1);
            yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 20)));
            const a = worker(dbA, "current");
            const repeat = yield* a.reconcileIssuedDeletion(runId, "present", 60 * 60_000);
            if (repeat.kind !== "reissue") throw new Error(repeat.kind);
            const refused = yield* Effect.exit(
              removeUnderDeletion({
                ledger: a,
                runId,
                ticket: repeat.ticket,
                remove: Effect.fail(removalRefused(new Error("ConflictException"))),
              }),
            );
            expect(Exit.isFailure(refused)).toBe(true);
            const kept = yield* row(runId);
            expect(kept?.deletionState).toBe("deleting-issued");
            expect(yield* a.admitRecovery(runId, NO_CLAIM)).toBe("deleting");
            // The old writer's request, recorded for it by the database, and the refused one.
            expect(kept?.deletionRequests).toEqual([
              { id: token, issuedAt: expect.any(Number), outcome: "unknown" },
              { id: repeat.ticket.token, issuedAt: expect.any(Number), outcome: "refused" },
            ]);
          }),
      );

      // Review 11 #4: the database keeps unsaved answers for current readers, but an old reader
      // weighs only the legacy status columns and would remove over them. While any unsaved answer
      // is on record, the database refuses an old writer's removal transitions outright.
      it.effect(
        "refuses an old reader's removal while an unsaved answer is on record (review 11 #4)",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const ledger = worker(dbA, "current-reader");
            const stale = yield* ledger.openObservation(runId, 60_000);
            const complete = yield* ledger.openObservation(runId, 60_000);
            const failed = yield* ledger.openObservation(runId, 60_000);
            if (stale === undefined || complete === undefined || failed === undefined) {
              throw new Error("fences");
            }
            yield* ledger.recordStatus(
              runId,
              savedStatus({ headN: 7, origin }),
              Date.now(),
              complete,
            );
            yield* withOld((repo) =>
              repo.attestCompletion({
                runId,
                executorId: runId,
                epoch: 1,
                captureN: 7,
                origin,
                attestedBy: "store",
              }),
            );
            yield* withOld((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(
                  captureStatus({
                    headN: 7,
                    complete: false,
                    incompleteReason: "snapshot-failed",
                    origin: { ...origin, bootId: "B", bootGeneration: 0, observation: 1 },
                  }),
                ),
                observedAt: new Date(),
                fence: failed.token,
              }),
            );
            yield* withOld((repo) =>
              repo.recordStatus({
                runId,
                status: storedCaptureStatus(
                  captureStatus({
                    headN: 7,
                    complete: false,
                    incompleteReason: "changed",
                    origin: { ...origin, observation: 90 },
                  }),
                ),
                observedAt: new Date(),
                fence: stale.token,
              }),
            );
            const currentRead = yield* ledger.read(runId);
            expect(
              currentRead.readable &&
                attestedCompleteFor(currentRead.entry, rollingExecutor(runId)),
            ).toBe(false);
            expect((yield* row(runId))?.unsavedStatuses).toHaveLength(2);
            // The old reader sees the seal cover A90 (its legacy status) and decides to remove; the
            // database refuses its authorization on the current evidence version.
            const version = (yield* row(runId))?.evidenceVersion ?? 0;
            const token = randomUUID();
            expect(
              Exit.isFailure(
                yield* Effect.exit(
                  withOld((repo) =>
                    repo.authorizeDeletion({
                      runId,
                      evidenceVersion: version,
                      token,
                      leaseMs: 60_000,
                    }),
                  ),
                ),
              ),
            ).toBe(true);
            expect((yield* row(runId))?.deletionState).toBeNull();
            // Nor may it record a removal as done over them.
            expect(
              Exit.isFailure(
                yield* Effect.exit(withOld((repo) => repo.completeDeletion({ runId, token }))),
              ),
            ).toBe(true);
            expect((yield* row(runId))?.deletionState).toBeNull();
            expect((yield* row(runId))?.unsavedStatuses).toHaveLength(2);
          }),
      );

      // Review 12 #3: the immediately previous sealant writer (review 11, 1d268ec) already marked its
      // transactions as a current writer, so the table's trigger let it through; but it knows no
      // per-request outcomes and released an issued removal on the refusal of its latest request,
      // while an earlier request, accepted with its reply lost, could still act. The marker is now
      // the ledger contract's version: every other value is an old writer.
      it.effect(
        "AUDIT R12 review11 marker bypass releases unknown request on a rolling upgrade",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const a = worker(dbA, "current");
            yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
            const authorized = yield* a.authorizeDeletion(
              runId,
              (yield* row(runId))?.evidenceVersion ?? 0,
            );
            if (authorized.kind !== "authorized") throw new Error(authorized.kind);
            // Request 1: accepted by the runtime, its reply lost.
            yield* Effect.exit(
              removeUnderDeletion({
                ledger: a,
                runId,
                ticket: authorized.ticket,
                remove: Effect.fail(new Error("accepted request lost response")),
              }),
            );
            // Its hold lapsed on unchanged evidence: request 2.
            const repeat = yield* a.reconcileIssuedDeletion(runId, "present", 60 * 60_000);
            if (repeat.kind !== "reissue") throw new Error(repeat.kind);
            expect(yield* a.issueDeletion(runId, repeat.ticket)).toBe(true);
            // The review 11 writer handles request 2's definitive refusal while request 1 is unknown.
            yield* Effect.gen(function* () {
              const repo = yield* review11.WorkspaceCaptureDrainRepo;
              yield* repo.releaseDeletion({ runId, token: repeat.ticket.token });
            }).pipe(
              Effect.provide(review11.layer.pipe(Layer.provide(Layer.succeed(SealantDB, dbB)))),
            );
            const after = yield* row(runId);
            // The removal stays issued with both requests on record, and excludes recovery and
            // observation until it is settled from the runtime.
            expect(after?.deletionState).toBe("deleting-issued");
            expect(
              after?.deletionRequests.filter((request) => request.outcome === "unknown"),
            ).toHaveLength(2);
            expect(after?.deletionExpiresAt?.getTime() ?? Infinity).toBeLessThanOrEqual(Date.now());
            yield* a.markRetained(runId, "first request pending");
            const claim = yield* a.claimRecovery(runId, 60_000);
            expect(yield* a.admitRecovery(runId, claim ?? NO_CLAIM)).toBe("deleting");
            expect(yield* a.openObservation(runId, 60_000)).toBeUndefined();
          }),
      );

      // The rule holds for every writer, the current one included: an issued removal ends only as
      // 'deleted', or with every request it sent whose outcome was unknown settled on the row.
      it.effect(
        "refuses any writer's release of an issued removal that drops a request of unknown outcome",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const a = worker(dbA, "current");
            yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
            const authorized = yield* a.authorizeDeletion(
              runId,
              (yield* row(runId))?.evidenceVersion ?? 0,
            );
            if (authorized.kind !== "authorized") throw new Error(authorized.kind);
            expect(yield* a.issueDeletion(runId, authorized.ticket)).toBe(true);
            const release = (requests: readonly WorkspaceCaptureDeletionRequest[]) =>
              ledgerWrites.releaseRemovalAsCurrentWriter(dbA, runId, requests);
            // Dropped, or left unknown: refused.
            expect(Exit.isFailure(yield* Effect.exit(release([])))).toBe(true);
            const [request] = (yield* row(runId))?.deletionRequests ?? [];
            if (request === undefined) throw new Error("no request recorded");
            expect(Exit.isFailure(yield* Effect.exit(release([request])))).toBe(true);
            expect((yield* row(runId))?.deletionState).toBe("deleting-issued");
            // Settled on the row: allowed.
            yield* release([{ ...request, outcome: "refused" }]);
            expect((yield* row(runId))?.deletionState).toBeNull();
          }),
      );

      // Contract '3' was Boat custody. The release that marks it is the previous one: the trigger
      // trusts only the current value, so its writes meet the old-writer guards like any other.
      it.effect(
        "holds a writer that marks the retired custody contract to the old-writer guards",
        () =>
          Effect.gen(function* () {
            const runId = yield* newRun();
            const a = worker(dbA, "current");
            yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
            const authorized = yield* a.authorizeDeletion(
              runId,
              (yield* row(runId))?.evidenceVersion ?? 0,
            );
            if (authorized.kind !== "authorized") throw new Error(authorized.kind);
            expect(yield* a.issueDeletion(runId, authorized.ticket)).toBe(true);
            const [request] = (yield* row(runId))?.deletionRequests ?? [];
            if (request === undefined) throw new Error("no request recorded");
            const settled = [{ ...request, outcome: "refused" as const }];
            // A current writer may give the removal up once its request is settled on the row. The
            // previous release's same write is not trusted to know that: the removal stays issued.
            yield* ledgerWrites.releaseRemovalAsContract(dbB, runId, settled, "3");
            expect(yield* row(runId)).toMatchObject({
              deletionState: "deleting-issued",
              deletionRequests: [request],
            });
            yield* ledgerWrites.releaseRemovalAsCurrentWriter(dbA, runId, settled);
            expect((yield* row(runId))?.deletionState).toBeNull();
          }),
      );

      it.effect("keeps an old worker off an executor a current recovery attempt holds", () =>
        Effect.gen(function* () {
          const runId = yield* newRun();
          const a = worker(dbA, "recovery");
          yield* a.recordStatus(runId, savedStatus({ headN: 7 }), Date.now());
          expect(yield* a.markRetained(runId, "test")).toBe(true);
          const dueToOld = () =>
            Effect.gen(function* () {
              return (yield* withOld((repo) =>
                repo.listRetainedDue({ limit: 10, runIds: [runId] }),
              )).map((due) => due.runId);
            });
          expect(yield* dueToOld()).toEqual([runId]);
          const claim = yield* a.claimRecovery(runId, 60_000);
          if (claim === undefined) throw new Error("not claimed");
          expect(yield* a.admitRecovery(runId, claim)).toBe("admitted");
          // An old worker, which knows no claims, does not find it due, even once asked to recover
          // it now; and its removal is refused.
          expect(yield* dueToOld()).toEqual([]);
          yield* withOld((repo) => repo.requestRecovery(runId));
          expect(yield* dueToOld()).toEqual([]);
          yield* current((repo) => repo.requestRecovery(runId));
          expect(yield* dueToOld()).toEqual([]);
          const requested = yield* row(runId);
          expect(requested?.nextRecoveryAt?.getTime()).toBeGreaterThanOrEqual(
            requested?.recoveryLeaseUntil?.getTime() ?? Infinity,
          );
          const version = (yield* row(runId))?.evidenceVersion ?? 0;
          const refused = yield* Effect.exit(
            Effect.gen(function* () {
              return yield* (yield* review9.WorkspaceCaptureDrainRepo).authorizeDeletion({
                runId,
                evidenceVersion: version,
                token: randomUUID(),
                leaseMs: 60_000,
              });
            }).pipe(
              Effect.provide(review9.layer.pipe(Layer.provide(Layer.succeed(SealantDB, dbB)))),
            ),
          );
          expect(Exit.isFailure(refused)).toBe(true);
          expect((yield* row(runId))?.deletionState).toBeNull();
          // The claim released (nothing scheduled after it): due again, to old and current alike.
          yield* a.releaseRecovery(runId, claim);
          expect(yield* dueToOld()).toEqual([runId]);
        }),
      );
    });
  });
});
