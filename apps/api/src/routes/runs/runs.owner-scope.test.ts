import {
  RunRepo,
  WorkspaceRepo,
  type Run,
  type RunRepoService,
  type WorkspaceRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runRow, workspaceRow } from "@sealant/db/testing/rows";
import { Effect, Layer, Result } from "effect";
import { describe, expect, it } from "vitest";

import { testApiEnv } from "../../config/api-env.fixture.js";
import type { ApiEnv } from "../../config/service.js";
import { RunExecPublisherService } from "../../services/control-plane-capabilities/service.js";
import { CurrentPrincipal, type RequestPrincipal } from "../../services/service-principals.js";
import { createRun, getRun, getRunChanges, listRuns, updateRun } from "./runs.module.js";

/**
 * CORE-03: every run operation is made for a named owner. These pin the refusals and that a
 * refused call reaches no write: the stubs count every mutation.
 */

const now = new Date("2026-09-17T00:00:00.000Z");
const ownedRun = (overrides: Partial<Run> = {}): Run =>
  runRow({
    workspaceId: "ws_a",
    ownerUserId: "usr_a",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

const world = (run = ownedRun()) => {
  const writes: Array<string> = [];
  const completions: Array<Parameters<RunRepoService["markRunCompleted"]>[0]> = [];
  const lookups: Array<string> = [];
  const wrote = (name: string) =>
    Effect.sync(() => {
      writes.push(name);
      return run;
    });
  const runs = fakeService<RunRepoService>({
    getRunById: (id: string) =>
      Effect.sync(() => {
        lookups.push(id);
        return id === run.id ? run : undefined;
      }),
    listRuns: () => Effect.succeed([run]),
    createRun: () => wrote("createRun"),
    markRunRunning: () => wrote("markRunRunning"),
    // As the repository: only a run that has not settled is completed.
    markRunCompleted: (input) =>
      run.status === "queued" || run.status === "running"
        ? Effect.sync(() => completions.push(input)).pipe(Effect.andThen(wrote("markRunCompleted")))
        : Effect.succeed(null),
    // As the repository: a run that settled is never written over as failed.
    markRunFailed: () =>
      run.status === "queued" || run.status === "running"
        ? wrote("markRunFailed")
        : Effect.succeed(null),
  });
  const workspaces = fakeService<WorkspaceRepoService>({
    getWorkspaceById: (id: string) =>
      Effect.succeed(
        id === "ws_a" ? workspaceRow({ id: "ws_a", ownerUserId: "usr_a" }) : undefined,
      ),
  });
  const layers = Layer.mergeAll(
    testApiEnv(),
    Layer.succeed(RunRepo, runs),
    Layer.succeed(WorkspaceRepo, workspaces),
    Layer.succeed(
      RunExecPublisherService,
      fakeService({
        wake: async () => {
          writes.push("wake");
        },
      }),
    ),
  );
  const execute = <A, E>(
    effect: Effect.Effect<A, E, RunRepo | WorkspaceRepo | RunExecPublisherService | ApiEnv>,
    principal: RequestPrincipal = { kind: "service" },
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provideService(CurrentPrincipal, principal),
        Effect.provide(layers),
        Effect.result,
      ),
    );
  return { writes, lookups, completions, run: execute };
};

describe("runs are read and changed for a named owner", () => {
  it("finds nothing for a read that names no owner, without a lookup", async () => {
    const { run, lookups } = world();
    const result = await run(getRun("run_1", undefined));
    expect(Result.isFailure(result)).toBe(true);
    expect(String(result)).toMatch(/ownerUserId is required/);
    expect(lookups).toEqual([]);
  });

  it("answers another owner's run exactly like a missing one", async () => {
    const { run } = world();
    const foreign = await run(getRun("run_1", "usr_b"));
    const missing = await run(getRun("run_nope", "usr_b"));
    expect(Result.isFailure(foreign) && Result.isFailure(missing)).toBe(true);
    expect(String(foreign).replace("run_1", "X")).toBe(String(missing).replace("run_nope", "X"));
    expect(Result.isSuccess(await run(getRun("run_1", "usr_a")))).toBe(true);
  });

  it("refuses a listing across owners", async () => {
    const { run } = world();
    expect(Result.isFailure(await run(listRuns({})))).toBe(true);
    expect(Result.isSuccess(await run(listRuns({ ownerUserId: "usr_a" })))).toBe(true);
  });

  it("an update that names no owner, or another owner, changes nothing", async () => {
    const { run, writes } = world();
    for (const ownerUserId of [undefined, "usr_b"]) {
      const result = await run(
        updateRun({
          runId: "run_1",
          payload: { ...(ownerUserId === undefined ? {} : { ownerUserId }), status: "completed" },
        }),
      );
      expect(Result.isFailure(result)).toBe(true);
    }
    expect(writes).toEqual([]);
  });

  it("a run is created only in the named owner's workspace", async () => {
    const { run, writes } = world();
    const result = await run(
      createRun({ workspaceId: "ws_a", ownerUserId: "usr_b", harnessId: "claude-code" }),
    );
    expect(Result.isFailure(result)).toBe(true);
    expect(String(result)).toMatch(/Workspace not found/);
    expect(writes).toEqual([]);
  });
});

describe("the SSH gateway's secret is a narrower authority than a service key", () => {
  const gateway: RequestPrincipal = { kind: "gateway" };

  it("creates interactive ssh runs only", async () => {
    const { run, writes } = world();
    const refused = await run(
      createRun({
        workspaceId: "ws_a",
        ownerUserId: "usr_a",
        harnessId: "claude-code",
        prompt: "rm -rf",
      }),
      gateway,
    );
    expect(Result.isFailure(refused)).toBe(true);
    expect(writes).toEqual([]);

    const recorded = await run(
      createRun({
        workspaceId: "ws_a",
        ownerUserId: "usr_a",
        harnessId: "ssh",
        mode: "interactive",
      }),
      gateway,
    );
    expect(Result.isSuccess(recorded)).toBe(true);
    expect(writes).toEqual(["createRun"]);
  });

  it("updates the runs it records and no other harness's", async () => {
    const harnessRun = world();
    const refused = await harnessRun.run(
      updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
      gateway,
    );
    expect(Result.isFailure(refused)).toBe(true);
    expect(harnessRun.writes).toEqual([]);

    const sshRun = world(ownedRun({ harnessId: "ssh", mode: "interactive", status: "running" }));
    const recorded = await sshRun.run(
      updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
      gateway,
    );
    expect(Result.isSuccess(recorded)).toBe(true);
    expect(sshRun.writes.length).toBeGreaterThan(0);
  });
});

describe("a run's changes say whether they were read", () => {
  const changesOf = async (overrides: Record<string, unknown>) => {
    const { run } = world(ownedRun(overrides));
    const result = await run(getRunChanges("run_1", "usr_a"));
    if (!Result.isSuccess(result)) throw new Error(String(result));
    return result.success;
  };

  it("a reading that found nothing is available and empty", async () => {
    expect(await changesOf({ status: "completed", diff: "", changedFiles: [] })).toEqual({
      files: [],
      diff: "",
      available: true,
    });
  });

  it("a finished run whose reading failed says so, never that nothing changed", async () => {
    expect(
      await changesOf({
        status: "completed",
        diff: null,
        changedFiles: null,
        changesReadFailedAt: now,
      }),
    ).toEqual({
      files: [],
      diff: "",
      available: false,
      unavailableReason: "reading the run's changes failed",
    });
  });

  it("a finished run no reading ran for says that, not that a reading failed", async () => {
    for (const status of ["completed", "cancelled", "failed"]) {
      expect(await changesOf({ status, diff: null, changedFiles: null })).toMatchObject({
        available: false,
        unavailableReason: "no reading of the run's changes was recorded",
      });
    }
  });

  it("a run that has not ended has no changes read yet", async () => {
    expect(await changesOf({ status: "running" })).toMatchObject({
      available: false,
      unavailableReason: "the run has not ended",
    });
  });
});

describe("a failure reported for a run that already settled", () => {
  it("answers with the run as it settled, never as missing", async () => {
    const { run } = world(ownedRun({ status: "completed", exitCode: 0 }));
    const result = await run(
      updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "failed" } }),
    );
    expect(Result.isSuccess(result) ? result.success : result.failure).toMatchObject({
      status: "completed",
      exitCode: 0,
    });
  });
});

describe("a completion reported for a run", () => {
  it("records no exit code when the caller names none", async () => {
    const { run, completions } = world(ownedRun({ status: "running" }));
    const result = await run(
      updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
    );
    expect(Result.isSuccess(result)).toBe(true);
    expect(completions).toEqual([{ id: "run_1", exitUnrecorded: true }]);
  });

  it("answers a run that already failed as it settled", async () => {
    const { run, completions } = world(ownedRun({ status: "failed", errorMessage: "reaped" }));
    const result = await run(
      updateRun({
        runId: "run_1",
        payload: { ownerUserId: "usr_a", status: "completed", exitCode: 0 },
      }),
    );
    expect(completions).toEqual([]);
    expect(Result.isSuccess(result) ? result.success : result.failure).toMatchObject({
      status: "failed",
    });
  });
});
