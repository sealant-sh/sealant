/**
 * A host VM executor's disks on its run's row, against a REAL Postgres: written before the runner
 * exists, read back by its recovery, and listed for base-image GC with whether the executor was
 * removed. Gated on SEALANT_TEST_DATABASE_URL (a disposable database with the migrations applied;
 * it writes rows under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/host-vm-disk-records.db.test.ts
 */
import { randomUUID } from "node:crypto";

import {
  type DB,
  SealantDB,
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
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const DIGEST = `sha256:${"cd".repeat(32)}`;

describe.skipIf(DATABASE_URL === undefined)("host VM disk records (Postgres)", () => {
  let db: DB;
  const userId = `user_host_vm_${randomUUID()}`;

  const repo = <A, E>(f: (repo: RuntimeInstances) => Effect.Effect<A, E>) =>
    Effect.runPromise(
      Effect.flatMap(RuntimeInstances, f).pipe(
        Effect.provide(
          Layer.mergeAll(
            WorkspaceRuntimeInstanceRepoLayer.layer,
            WorkspaceRuntimeLaunchRepoLayer.layer,
            WorkspaceRuntimeRemainsRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
        ),
      ),
    );

  /** A run whose launch has written its `pending` row, as the worker does before `launch`. */
  const pendingRun = async (): Promise<string> => {
    const runId = `run_host_vm_${randomUUID()}`;
    await Effect.runPromise(
      db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId }),
    );
    await repo((instances) =>
      instances.upsertRuntimeInstance({ runId, status: "pending", sourceKind: "capture" }),
    );
    return runId;
  };

  /** The adapter's owner's runner: the run's rows over this test's database. */
  const records = () =>
    databaseHostVmDiskRecords((effect, options) =>
      Effect.runPromise(
        Effect.provide(
          effect,
          Layer.mergeAll(
            WorkspaceRuntimeInstanceRepoLayer.layer,
            WorkspaceRuntimeRemainsRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
        ),
        options,
      ),
    );

  beforeAll(async () => {
    db = await databases.open(DATABASE_URL ?? "");
    await Effect.runPromise(
      db.insert(user).values({ id: userId, name: "host-vm", email: `${userId}@example.test` }),
    );
  });

  it("keeps a run's disks on its row for its recovery, until and after its removal", async () => {
    const runId = await pendingRun();
    const store = records();
    const dataDiskPath = `/var/lib/mend/vm-data/sealant-vm-${runId}/data.img`;
    expect(await store.load(runId)).toBeUndefined();

    await store.record({
      runId,
      dataDiskPath,
      baseImageDigest: DIGEST,
      runnerEgress: { mode: "restricted", allowTcpPorts: [5432] },
    });
    expect(await store.load(runId)).toEqual({ dataDiskPath, baseImageDigest: DIGEST });
    // The runner's firewall, for a policy applied while it runs.
    expect(
      (await repo((instances) => instances.getRuntimeInstanceByRunId(runId)))?.hostVmRunnerEgress,
    ).toEqual({ mode: "restricted", allowTcpPorts: [5432] });

    const mine = () =>
      repo((instances) => instances.listHostVmBaseImages()).then((rows) =>
        rows.filter((row) => row.runId === runId),
      );
    expect(await mine()).toEqual([
      { runId, dataDiskPath, baseImageDigest: DIGEST, removed: false },
    ]);

    // The launch's later writes never clear them, and a confirmed removal is what GC reads.
    await repo((instances) =>
      instances.upsertRuntimeInstance({
        runId,
        status: "ready",
        adapter: "host-vm",
        resourceId: `sealant-vm-${runId}`,
        reference: `sealant-vm-${runId}`,
      }),
    );
    await repo((instances) => instances.markRemoved({ runId, resourceId: `sealant-vm-${runId}` }));
    expect(await store.load(runId)).toEqual({ dataDiskPath, baseImageDigest: DIGEST });
    expect(await mine()).toEqual([{ runId, dataDiskPath, baseImageDigest: DIGEST, removed: true }]);
  });

  it("keeps the first instant a claim was asked for, through every later write", async () => {
    const runId = await pendingRun();
    const claimedAt = () =>
      repo((instances) => instances.getRuntimeInstanceByRunId(runId)).then(
        (row) => row?.captureClaimedAt ?? null,
      );
    expect(await claimedAt()).toBeNull();
    await repo((instances) => instances.markCaptureClaimed({ runId }));
    const first = await claimedAt();
    expect(first).toBeInstanceOf(Date);
    await repo((instances) => instances.markCaptureClaimed({ runId }));
    await repo((instances) =>
      instances.upsertRuntimeInstance({ runId, status: "ready", adapter: "host-vm" }),
    );
    expect(await claimedAt()).toEqual(first);
  });

  it("refuses to record disks for a run with no launch row", async () => {
    await expect(
      records().record({
        runId: `run_missing_${randomUUID()}`,
        dataDiskPath: "/x/data.img",
        baseImageDigest: DIGEST,
      }),
    ).rejects.toThrow(/No runtime instance exists/);
  });
});
