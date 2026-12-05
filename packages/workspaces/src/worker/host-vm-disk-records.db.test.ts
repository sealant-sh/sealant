/**
 * A host VM executor's disks on its run's row, against a REAL Postgres: written before the runner
 * exists, read back by its recovery, and listed for base-image GC with whether the executor was
 * removed. Gated on SEALANT_TEST_DATABASE_URL (a disposable database with the migrations applied;
 * it writes rows under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/host-vm-disk-records.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  SealantDB,
  type DB,
  user,
  workspaceAttempts,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import type { HostVmDiskRecords } from "../runtime/host-vm-runtime-adapter.js";
import { databaseHostVmDiskRecords } from "./host-vm-disk-records.js";

/** The 3 repositories that replaced `WorkspaceRuntimeInstanceRepo`, as one handle for the tests below. */
type RuntimeInstances = WorkspaceRuntimeInstanceRepoService &
  WorkspaceRuntimeLaunchRepoService &
  WorkspaceRuntimeRemainsRepoService;
const RuntimeInstances: Effect.Effect<
  RuntimeInstances,
  never,
  WorkspaceRuntimeInstanceRepo | WorkspaceRuntimeLaunchRepo | WorkspaceRuntimeRemainsRepo
> = Effect.gen(function* () {
  return {
    ...(yield* WorkspaceRuntimeInstanceRepo),
    ...(yield* WorkspaceRuntimeLaunchRepo),
    ...(yield* WorkspaceRuntimeRemainsRepo),
  };
});

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const DIGEST = `sha256:${"cd".repeat(32)}`;
/** The records over this test's database, each call awaited. */
const records = (db: DB) => {
  const repos = Layer.mergeAll(
    WorkspaceRuntimeInstanceRepoLayer.layer,
    WorkspaceRuntimeRemainsRepoLayer.layer,
  ).pipe(Layer.provide(Layer.succeed(SealantDB, db)));
  const built = Effect.runPromise(Effect.provide(databaseHostVmDiskRecords, repos));
  return {
    record: async (input: Parameters<HostVmDiskRecords["record"]>[0]) =>
      Effect.runPromise((await built).record(input)),
    load: async (runId: string) => Effect.runPromise((await built).load(runId)),
  };
};

describe.skipIf(DATABASE_URL === undefined)("host VM disk records (Postgres)", () => {
  const userId = `user_host_vm_${randomUUID()}`;

  const repo = <A, E>(f: (repo: RuntimeInstances) => Effect.Effect<A, E>) =>
    Effect.flatMap(RuntimeInstances, f).pipe(
      Effect.provide(
        Layer.mergeAll(
          WorkspaceRuntimeInstanceRepoLayer.layer,
          WorkspaceRuntimeLaunchRepoLayer.layer,
          WorkspaceRuntimeRemainsRepoLayer.layer,
        ),
      ),
    );

  /** A run whose launch has written its `pending` row, as the worker does before `launch`. */
  const pendingRun = () =>
    Effect.gen(function* () {
      const db = yield* SealantDB;
      const runId = `run_host_vm_${randomUUID()}`;
      yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
      yield* repo((instances) =>
        instances.upsertRuntimeInstance({ runId, status: "pending", sourceKind: "capture" }),
      );
      return runId;
    });
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db
        .insert(user)
        .values({ id: userId, name: "host-vm", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect("keeps a run's disks on its row for its recovery, until and after its removal", () =>
      Effect.gen(function* () {
        const runId = yield* pendingRun();
        const store = records(yield* SealantDB);
        const dataDiskPath = `/var/lib/mend/vm-data/sealant-vm-${runId}/data.img`;
        expect(yield* Effect.promise(() => store.load(runId))).toBeUndefined();

        yield* Effect.promise(() =>
          store.record({
            runId,
            dataDiskPath,
            baseImageDigest: DIGEST,
            runnerEgress: { mode: "restricted", allowTcpPorts: [5432] },
          }),
        );
        expect(yield* Effect.promise(() => store.load(runId))).toEqual({
          dataDiskPath,
          baseImageDigest: DIGEST,
        });
        // The runner's firewall, for a policy applied while it runs.
        expect(
          (yield* repo((instances) => instances.getRuntimeInstanceByRunId(runId)))
            ?.hostVmRunnerEgress,
        ).toEqual({ mode: "restricted", allowTcpPorts: [5432] });

        const mine = () =>
          repo((instances) => instances.listHostVmBaseImages()).pipe(
            Effect.map((rows) => rows.filter((row) => row.runId === runId)),
          );
        expect(yield* mine()).toEqual([
          { runId, dataDiskPath, baseImageDigest: DIGEST, removed: false },
        ]);

        // The launch's later writes never clear them, and a confirmed removal is what GC reads.
        yield* repo((instances) =>
          instances.upsertRuntimeInstance({
            runId,
            status: "ready",
            adapter: "host-vm",
            resourceId: `sealant-vm-${runId}`,
            reference: `sealant-vm-${runId}`,
          }),
        );
        yield* repo((instances) =>
          instances.markRemoved({ runId, resourceId: `sealant-vm-${runId}` }),
        );
        expect(yield* Effect.promise(() => store.load(runId))).toEqual({
          dataDiskPath,
          baseImageDigest: DIGEST,
        });
        expect(yield* mine()).toEqual([
          { runId, dataDiskPath, baseImageDigest: DIGEST, removed: true },
        ]);
      }),
    );

    it.effect("keeps the first instant a claim was asked for, through every later write", () =>
      Effect.gen(function* () {
        const runId = yield* pendingRun();
        const claimedAt = () =>
          repo((instances) => instances.getRuntimeInstanceByRunId(runId)).pipe(
            Effect.map((row) => row?.captureClaimedAt ?? null),
          );
        expect(yield* claimedAt()).toBeNull();
        yield* repo((instances) => instances.markCaptureClaimed({ runId }));
        const first = yield* claimedAt();
        expect(first).toBeInstanceOf(Date);
        yield* repo((instances) => instances.markCaptureClaimed({ runId }));
        yield* repo((instances) =>
          instances.upsertRuntimeInstance({ runId, status: "ready", adapter: "host-vm" }),
        );
        expect(yield* claimedAt()).toEqual(first);
      }),
    );

    it.effect("refuses to record disks for a run with no launch row", () =>
      Effect.gen(function* () {
        const store = records(yield* SealantDB);
        // The adapter's own Promise API: its rejection is what the adapter sees.
        yield* Effect.promise(() =>
          expect(
            store.record({
              runId: `run_missing_${randomUUID()}`,
              dataDiskPath: "/x/data.img",
              baseImageDigest: DIGEST,
            }),
          ).rejects.toThrow(/No runtime instance exists/),
        );
      }),
    );
  });
});
