/**
 * Admission to a resource domain's budget against real Postgres: reservations and events racing
 * on two connections queue for the domain and never exceed it, a repeat charges once, an
 * unconfirmed outcome stays charged, only a confirmed stop or purge releases, a backup draws on its
 * volume's reserve, and a fenced or archived domain still admits preservation. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  RESOURCE_DOMAIN_ADMISSION_ISOLATION,
  type ResourceDomainAdmissionRequest,
  type ResourceDomainAllocationEvent,
  type ResourceDomainBudget,
  ResourceDomainRepo,
  SealantDB,
  user,
  ResourceDomainRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Cause, Deferred, Effect, Exit, Fiber, Redacted } from "effect";

import {
  admitToResourceDomain,
  recordResourceDomainAllocation,
} from "./resource-domain-admission.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const compute = (cpuMillicores: number, memoryBytes = 1): ResourceDomainAdmissionRequest => ({
  use: "compute",
  objectKey: `service:${randomUUID()}`,
  cpuMillicores,
  memoryBytes,
});
const volume = (storageBytes: number, protectionBytes = 0): ResourceDomainAdmissionRequest => ({
  use: "volume",
  objectKey: `volume:${randomUUID()}`,
  storageBytes,
  protectionBytes,
});

const admission = (
  resourceDomainId: string,
  request: ResourceDomainAdmissionRequest,
  operationKey: string = randomUUID(),
) => admitToResourceDomain({ resourceDomainId, operationKey, request });
const backup = (
  sourceObjectKey: string,
  protectionBytes: number,
): ResourceDomainAdmissionRequest => ({
  use: "protection",
  objectKey: `backup:${randomUUID()}`,
  sourceObjectKey,
  protectionBytes,
});
const record = (
  resourceDomainId: string,
  allocationId: string,
  event: ResourceDomainAllocationEvent,
) => recordResourceDomainAllocation({ resourceDomainId, allocationId, event });

/** `effect` inside a REPEATABLE READ transaction. */
const repeatable = <A, E>(effect: Effect.Effect<A, E, ResourceDomainRepo>) =>
  Effect.flatMap(SealantDB, (sql) =>
    sql.transaction(() =>
      Effect.andThen(sql.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"), effect),
    ),
  );
const viaRepo = (use: (repo: ResourceDomainRepo["Service"]) => Effect.Effect<unknown, unknown>) =>
  Effect.flatMap(ResourceDomainRepo, use);
const provided = <A, E>(effect: Effect.Effect<A, E, ResourceDomainRepo | SealantDB>) =>
  effect.pipe(Effect.provide(ResourceDomainRepoLayer.layer));

describe.skipIf(DATABASE_URL === undefined)("resource domain admission (Postgres)", () => {
  const Fixture = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const run = <A, E>(effect: Effect.Effect<A, E, ResourceDomainRepo | SealantDB>) =>
      provided(effect);
    /** The typed failure an effect ends in. */
    const failure = <A, E>(effect: Effect.Effect<A, E, ResourceDomainRepo | SealantDB>) =>
      Effect.gen(function* () {
        const exit = yield* Effect.exit(provided(effect));
        if (Exit.isSuccess(exit)) throw new Error("expected a failure");
        return Cause.squash(exit.cause);
      });

    const domain = (budget: Partial<ResourceDomainBudget>) =>
      Effect.gen(function* () {
        const ensured = yield* run(
          Effect.flatMap(ResourceDomainRepo, (repo) =>
            repo.ensure(`test:${randomUUID()}`, {
              cpuMillicores: 0,
              memoryBytes: 0,
              storageBytes: 0,
              ...budget,
            }),
          ),
        );
        return ensured.domain.id;
      });
    const admit = (...args: Parameters<typeof admission>) => run(admission(...args));
    const charge = (resourceDomainId: string) =>
      Effect.gen(function* () {
        return (yield* run(
          Effect.flatMap(ResourceDomainRepo, (repo) => repo.getBudget(resourceDomainId)),
        ))?.charge;
      });
    const setBudget = (resourceDomainId: string, revision: number, budget: ResourceDomainBudget) =>
      run(
        Effect.flatMap(ResourceDomainRepo, (repo) =>
          repo.setBudget({ resourceDomainId, revision, budget }),
        ),
      );

    /**
     * `held` runs in a transaction that stays open while `late` starts on another connection, then
     * commits. Answers whether `late` was still waiting when `held` committed, and both results.
     */
    const race = <A, E, B, F>(
      held: Effect.Effect<A, E, ResourceDomainRepo>,
      late: Effect.Effect<B, F, ResourceDomainRepo>,
    ) =>
      run(
        Effect.gen(function* () {
          const done = yield* Deferred.make<void>();
          const commit = yield* Deferred.make<void>();
          const first = yield* Effect.forkChild(
            Effect.flatMap(SealantDB, (sql) =>
              sql.transaction(() =>
                held.pipe(
                  Effect.tap(() => Deferred.succeed(done, undefined)),
                  Effect.tap(() => Deferred.await(commit)),
                ),
              ),
            ),
          );
          yield* Deferred.await(done);
          const second = yield* Effect.forkChild(Effect.exit(late));
          yield* Effect.sleep("300 millis");
          const waited = second.pollUnsafe() === undefined;
          yield* Deferred.succeed(commit, undefined);
          return { waited, held: yield* Fiber.join(first), late: yield* Fiber.join(second) };
        }),
      );

    it.effect(
      "serializes two reservations on two connections, so they never exceed the budget",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ storageBytes: 100 });
          const raced = yield* race(admission(id, volume(60)), admission(id, volume(60)));
          expect(yield* charge(id)).toMatchObject({ reserved: { storageBytes: 60 } });
          expect(Exit.isFailure(raced.late)).toBe(true);
          expect(raced.waited).toBe(true);

          const burst = yield* run(
            Effect.all(
              Array.from({ length: 12 }, () => Effect.exit(admission(id, volume(5)))),
              { concurrency: "unbounded" },
            ),
          );
          expect(burst.filter(Exit.isSuccess)).toHaveLength(8);
          expect(yield* charge(id)).toMatchObject({ reserved: { storageBytes: 100 } });
        }),
    );

    it.effect("charges a repeated admission once, and refuses its key for another request", () =>
      Effect.gen(function* () {
        const id = yield* domain({ cpuMillicores: 1000, memoryBytes: 1000 });
        const request = compute(600, 600);
        const [first, again] = [
          yield* admit(id, request, "op-1"),
          yield* admit(id, request, "op-1"),
        ];
        expect(first.replayed).toBe(false);
        expect(again).toEqual({ allocation: first.allocation, replayed: true });
        expect(yield* charge(id)).toMatchObject({
          reserved: { cpuMillicores: 600, memoryBytes: 600 },
        });
        expect(yield* failure(admission(id, compute(10, 10), "op-1"))).toMatchObject({
          _tag: "ResourceDomainAdmissionRefusedError",
          reason: "operation-key-reused",
        });
      }),
    );

    it.effect("keeps an unconfirmed admission charged until its outcome is confirmed", () =>
      Effect.gen(function* () {
        const id = yield* domain({ cpuMillicores: 1000, memoryBytes: 1000 });
        const { allocation } = yield* admit(id, compute(700, 700));
        // The runtime never answered: nothing is recorded, and the charge stays.
        expect(yield* failure(admission(id, compute(400, 1)))).toMatchObject({
          _tag: "ResourceDomainBudgetReachedError",
          dimension: "cpuMillicores",
          used: 0,
          reserved: 700,
        });
        yield* run(record(id, allocation.id, "created"));
        expect(yield* charge(id)).toMatchObject({
          used: { cpuMillicores: 700 },
          reserved: { cpuMillicores: 0 },
        });
      }),
    );

    it.effect(
      "releases compute only on a confirmed stop, and storage only on a confirmed purge",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ cpuMillicores: 1000, memoryBytes: 1000, storageBytes: 1000 });
          const workloadRequest = compute(500, 500);
          const workload = (yield* admit(id, workloadRequest)).allocation;
          const data = (yield* admit(id, volume(400, 100))).allocation;
          yield* run(record(id, workload.id, "created"));
          yield* run(record(id, data.id, "created"));

          for (const [allocation, wrong] of [
            [workload, "purged"],
            [data, "stopped"],
          ] as const) {
            expect(yield* failure(record(id, allocation.id, wrong))).toMatchObject({
              reason: "event-does-not-apply",
            });
          }
          yield* run(record(id, data.id, "archived"));
          expect(yield* charge(id)).toEqual({
            used: { cpuMillicores: 500, memoryBytes: 500, storageBytes: 500 },
            reserved: { cpuMillicores: 0, memoryBytes: 0, storageBytes: 0 },
            archivedBytes: 400,
            protectionBytes: 0,
          });

          yield* run(record(id, workload.id, "stopped"));
          expect(yield* run(record(id, workload.id, "stopped"))).toMatchObject({
            state: "released",
          });
          yield* run(record(id, data.id, "purged"));
          expect(yield* charge(id)).toMatchObject({
            used: { cpuMillicores: 0, memoryBytes: 0, storageBytes: 0 },
            archivedBytes: 0,
          });
          // A delayed repeat of a released admission is not admitted again.
          expect(
            yield* failure(admission(id, workloadRequest, workload.operationKey)),
          ).toMatchObject({
            reason: "operation-released",
          });
        }),
    );

    it.effect(
      "leaves held allocations alone when the budget is lowered, and refuses the next one",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ cpuMillicores: 1000, memoryBytes: 1000, storageBytes: 1000 });
          const { allocation } = yield* admit(id, compute(800, 100));
          yield* run(record(id, allocation.id, "created"));
          expect(
            yield* setBudget(id, 1, { cpuMillicores: 500, memoryBytes: 1000, storageBytes: 1000 }),
          ).toMatchObject({ kind: "set" });

          expect(yield* charge(id)).toMatchObject({ used: { cpuMillicores: 800 } });
          expect(yield* failure(admission(id, compute(1, 1)))).toMatchObject({
            _tag: "ResourceDomainBudgetReachedError",
            dimension: "cpuMillicores",
            used: 800,
            requested: 1,
            limit: 500,
          });
          // Only the dimension over its limit refuses: storage still has room.
          expect((yield* admit(id, volume(10))).replayed).toBe(false);
          expect(yield* run(record(id, allocation.id, "stopped"))).toMatchObject({
            state: "released",
          });
        }),
    );

    it.effect(
      "names used, requested and limit with the remedies, and nothing the request sent",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ storageBytes: 1000 });
          yield* admit(id, volume(900));
          const request = volume(150, 50);
          const operationKey = `op-${randomUUID()}`;
          const refusal = yield* failure(admission(id, request, operationKey));
          expect(refusal).toMatchObject({
            _tag: "ResourceDomainBudgetReachedError",
            dimension: "storageBytes",
            used: 0,
            reserved: 900,
            requested: 200,
            limit: 1000,
            remedies: ["raise-budget", "purge-objects"],
          });
          const said = JSON.stringify(refusal);
          expect(said).toContain("Raise the budget, or purge objects you choose");
          expect(said).not.toContain(request.objectKey);
          expect(said).not.toContain(operationKey);
          expect(yield* failure(admission(id, compute(1, 1)))).toMatchObject({
            dimension: "cpuMillicores",
            remedies: ["raise-budget", "stop-objects"],
          });
        }),
    );

    it.effect.each(["fenced", "archived"] as const)(
      "admits preservation of a held volume while %s, and no new work",
      (state) =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const id = yield* domain({ cpuMillicores: 100, memoryBytes: 100, storageBytes: 1000 });
          const data = (yield* admit(id, volume(500))).allocation;
          // Fencing and archiving arrive with their own routes; set the state they leave.
          yield* db.execute(
            `UPDATE "resource_domains" SET "state" = '${state}' WHERE "id" = '${id}'`,
          );

          const kept = yield* admit(id, backup(data.objectKey, 300));
          expect(kept.allocation).toMatchObject({ use: "protection", state: "reserved" });
          for (const work of [volume(10), compute(1, 1)]) {
            expect(yield* failure(admission(id, work))).toMatchObject({
              reason: "domain-not-active",
            });
          }
          expect(yield* failure(admission(id, backup("volume:not-held", 1)))).toMatchObject({
            reason: "no-source-volume",
          });
          // Preservation stays inside the shared allowance.
          expect(yield* failure(admission(id, backup(data.objectKey, 201)))).toMatchObject({
            _tag: "ResourceDomainBudgetReachedError",
            reserved: 800,
            limit: 1000,
          });
        }),
    );

    it.effect(
      "draws a backup from its volume's reserve, and keeps it charged after the volume's purge",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ storageBytes: 1000 });
          const data = (yield* admit(id, volume(700, 300))).allocation;
          // The budget is full, and the backup fits the reserve: it charges nothing more.
          const kept = (yield* admit(id, backup(data.objectKey, 300))).allocation;
          expect(yield* charge(id)).toMatchObject({
            reserved: { storageBytes: 1000 },
            protectionBytes: 300,
          });
          expect(yield* failure(admission(id, backup(data.objectKey, 1)))).toMatchObject({
            requested: 1,
            reserved: 1000,
          });
          yield* run(record(id, data.id, "purged"));
          expect(yield* charge(id)).toMatchObject({
            reserved: { storageBytes: 300 },
            protectionBytes: 300,
          });
          yield* run(record(id, kept.id, "purged"));
          expect(yield* charge(id)).toMatchObject({
            reserved: { storageBytes: 0 },
            protectionBytes: 0,
          });
        }),
    );

    it.effect(
      "replays a backup only when it names the same source, even after that source's purge",
      () =>
        Effect.gen(function* () {
          const id = yield* domain({ storageBytes: 1000 });
          const a = (yield* admit(id, volume(100, 200))).allocation;
          const b = (yield* admit(id, volume(100))).allocation;
          const objectKey = `backup:${randomUUID()}`;
          const backupOf = (sourceObjectKey: string): ResourceDomainAdmissionRequest => ({
            use: "protection",
            objectKey,
            sourceObjectKey,
            protectionBytes: 200,
          });
          const request = backupOf(a.objectKey);
          const kept = (yield* admit(id, request, "backup-once")).allocation;
          for (const sourceObjectKey of [b.objectKey, "volume:never-held"]) {
            expect(
              yield* failure(admission(id, backupOf(sourceObjectKey), "backup-once")),
            ).toMatchObject({
              _tag: "ResourceDomainAdmissionRefusedError",
              reason: "operation-key-reused",
            });
          }
          yield* run(record(id, a.id, "purged"));
          const charged = yield* charge(id);
          expect(charged).toMatchObject({ reserved: { storageBytes: 300 }, protectionBytes: 200 });
          expect(yield* admit(id, request, "backup-once")).toEqual({
            allocation: kept,
            replayed: true,
          });
          expect(yield* charge(id)).toEqual(charged);
        }),
    );

    it.effect(
      "queues a purge and a backup of the purged volume, so the backup never outlives its check",
      () =>
        Effect.gen(function* () {
          // The budget is full: before the purge a backup does not fit; after it, it has no volume.
          const id = yield* domain({ storageBytes: 100 });
          const data = (yield* admit(id, volume(100))).allocation;
          const purgeFirst = yield* race(
            record(id, data.id, "purged"),
            admission(id, backup(data.objectKey, 50)),
          );
          expect(purgeFirst.waited).toBe(true);
          expect(
            Exit.isFailure(purgeFirst.late) && Cause.squash(purgeFirst.late.cause),
          ).toMatchObject({
            reason: "no-source-volume",
          });
          expect(yield* charge(id)).toMatchObject({
            reserved: { storageBytes: 0 },
            protectionBytes: 0,
          });

          const other = (yield* admit(id, volume(100))).allocation;
          const backupFirst = yield* race(
            admission(id, backup(other.objectKey, 50)).pipe(Effect.exit),
            record(id, other.id, "purged"),
          );
          expect(backupFirst.waited).toBe(true);
          expect(backupFirst.held).toMatchObject({ _tag: "Failure" });
          expect(yield* charge(id)).toMatchObject({
            reserved: { storageBytes: 0 },
            protectionBytes: 0,
          });
        }),
    );

    it.effect("refuses an amount it cannot hold exactly as an invalid amount, never a defect", () =>
      Effect.gen(function* () {
        const id = yield* domain({ storageBytes: Number.MAX_SAFE_INTEGER });
        for (const request of [
          volume(Number.MAX_SAFE_INTEGER, 1),
          volume(Number.MAX_SAFE_INTEGER, 2),
          volume(Number.MAX_SAFE_INTEGER + 1),
          volume(Number.MAX_SAFE_INTEGER + 2),
        ]) {
          expect(yield* failure(admission(id, request))).toMatchObject({
            _tag: "ResourceDomainAdmissionRefusedError",
            reason: "invalid-amount",
          });
        }
        yield* admit(id, volume(Number.MAX_SAFE_INTEGER - 1));
        expect(yield* failure(admission(id, volume(Number.MAX_SAFE_INTEGER - 1, 1)))).toMatchObject(
          {
            _tag: "ResourceDomainBudgetReachedError",
            reserved: Number.MAX_SAFE_INTEGER - 1,
            requested: Number.MAX_SAFE_INTEGER,
            limit: Number.MAX_SAFE_INTEGER,
          },
        );
      }),
    );

    it.effect("lets a member grant through while an admission holds the domain", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const id = yield* domain({ storageBytes: 100 });
        const person = `user_admission_${randomUUID()}`;
        yield* db
          .insert(user)
          .values({ id: person, name: "admission", email: `${person}@example.test` });
        const grant = Effect.flatMap(ResourceDomainRepo, (repo) =>
          repo.decideMember({ resourceDomainId: id, userId: person, state: "member", version: 1 }),
        );
        const raced = yield* race(admission(id, volume(10)), grant);
        expect(raced.waited).toBe(false);
        expect(raced.late).toMatchObject({ _tag: "Success", value: { kind: "decided" } });
      }),
    );

    it.effect("refuses to admit or record at any isolation but READ COMMITTED", () =>
      Effect.gen(function* () {
        const id = yield* domain({ storageBytes: 100 });
        const data = (yield* admit(id, volume(10))).allocation;
        const refusal = <A, E>(effect: Effect.Effect<A, E, ResourceDomainRepo>) =>
          Effect.gen(function* () {
            return String(yield* failure(repeatable(effect)));
          });
        const operationKey = randomUUID();
        expect(
          yield* refusal(
            viaRepo((repo) =>
              repo.admit({ resourceDomainId: id, operationKey, request: volume(10) }),
            ),
          ),
        ).toContain(RESOURCE_DOMAIN_ADMISSION_ISOLATION);
        expect(
          yield* refusal(
            viaRepo((repo) =>
              repo.record({ resourceDomainId: id, allocationId: data.id, event: "created" }),
            ),
          ),
        ).toContain(RESOURCE_DOMAIN_ADMISSION_ISOLATION);
        expect(yield* charge(id)).toMatchObject({ reserved: { storageBytes: 10 } });
      }),
    );
  });
});
