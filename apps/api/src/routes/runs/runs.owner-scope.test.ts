import { describe, expect, it } from "@effect/vitest";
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
        wake: () =>
          Effect.sync(() => {
            writes.push("wake");
          }),
      }),
    ),
  );
  const execute = <A, E>(
    effect: Effect.Effect<A, E, RunRepo | WorkspaceRepo | RunExecPublisherService | ApiEnv>,
    principal: RequestPrincipal = { kind: "service" },
  ) =>
    effect.pipe(
      Effect.provideService(CurrentPrincipal, principal),
      Effect.provide(layers),
      Effect.result,
    );
  return { writes, lookups, completions, run: execute };
};

describe("runs are read and changed for a named owner", () => {
  it.effect("finds nothing for a read that names no owner, without a lookup", () =>
    Effect.gen(function* () {
      const { run, lookups } = world();
      const result = yield* run(getRun("run_1", undefined));
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/ownerUserId is required/);
      expect(lookups).toEqual([]);
    }),
  );

  it.effect("answers another owner's run exactly like a missing one", () =>
    Effect.gen(function* () {
      const { run } = world();
      const foreign = yield* run(getRun("run_1", "usr_b"));
      const missing = yield* run(getRun("run_nope", "usr_b"));
      expect(Result.isFailure(foreign) && Result.isFailure(missing)).toBe(true);
      expect(String(foreign).replace("run_1", "X")).toBe(String(missing).replace("run_nope", "X"));
      expect(Result.isSuccess(yield* run(getRun("run_1", "usr_a")))).toBe(true);
    }),
  );

  it.effect("refuses a listing across owners", () =>
    Effect.gen(function* () {
      const { run } = world();
      expect(Result.isFailure(yield* run(listRuns({})))).toBe(true);
      expect(Result.isSuccess(yield* run(listRuns({ ownerUserId: "usr_a" })))).toBe(true);
    }),
  );

  it.effect("an update that names no owner, or another owner, changes nothing", () =>
    Effect.gen(function* () {
      const { run, writes } = world();
      for (const ownerUserId of [undefined, "usr_b"]) {
        const result = yield* run(
          updateRun({
            runId: "run_1",
            payload: { ...(ownerUserId === undefined ? {} : { ownerUserId }), status: "completed" },
          }),
        );
        expect(Result.isFailure(result)).toBe(true);
      }
      expect(writes).toEqual([]);
    }),
  );

  it.effect("a run is created only in the named owner's workspace", () =>
    Effect.gen(function* () {
      const { run, writes } = world();
      const result = yield* run(
        createRun({ workspaceId: "ws_a", ownerUserId: "usr_b", harnessId: "claude-code" }),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/Workspace not found/);
      expect(writes).toEqual([]);
    }),
  );
});

describe("the SSH gateway's secret is a narrower authority than a service key", () => {
  const gateway: RequestPrincipal = { kind: "gateway" };

  it.effect("creates interactive ssh runs only", () =>
    Effect.gen(function* () {
      const { run, writes } = world();
      const refused = yield* run(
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

      const recorded = yield* run(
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
    }),
  );

  it.effect("updates the runs it records and no other harness's", () =>
    Effect.gen(function* () {
      const harnessRun = world();
      const refused = yield* harnessRun.run(
        updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
        gateway,
      );
      expect(Result.isFailure(refused)).toBe(true);
      expect(harnessRun.writes).toEqual([]);

      const sshRun = world(ownedRun({ harnessId: "ssh", mode: "interactive", status: "running" }));
      const recorded = yield* sshRun.run(
        updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
        gateway,
      );
      expect(Result.isSuccess(recorded)).toBe(true);
      expect(sshRun.writes.length).toBeGreaterThan(0);
    }),
  );
});

describe("a run's changes say whether they were read", () => {
  const changesOf = (overrides: Record<string, unknown>) =>
    Effect.gen(function* () {
      const { run } = world(ownedRun(overrides));
      const result = yield* run(getRunChanges("run_1", "usr_a"));
      if (!Result.isSuccess(result)) throw new Error(String(result));
      return result.success;
    });

  it.effect("a reading that found nothing is available and empty", () =>
    Effect.gen(function* () {
      expect(yield* changesOf({ status: "completed", diff: "", changedFiles: [] })).toEqual({
        files: [],
        diff: "",
        available: true,
      });
    }),
  );

  it.effect("a finished run whose reading failed says so, never that nothing changed", () =>
    Effect.gen(function* () {
      expect(
        yield* changesOf({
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
    }),
  );

  it.effect("a finished run no reading ran for says that, not that a reading failed", () =>
    Effect.gen(function* () {
      for (const status of ["completed", "cancelled", "failed"]) {
        expect(yield* changesOf({ status, diff: null, changedFiles: null })).toMatchObject({
          available: false,
          unavailableReason: "no reading of the run's changes was recorded",
        });
      }
    }),
  );

  it.effect("a run that has not ended has no changes read yet", () =>
    Effect.gen(function* () {
      expect(yield* changesOf({ status: "running" })).toMatchObject({
        available: false,
        unavailableReason: "the run has not ended",
      });
    }),
  );
});

describe("a failure reported for a run that already settled", () => {
  it.effect("answers with the run as it settled, never as missing", () =>
    Effect.gen(function* () {
      const { run } = world(ownedRun({ status: "completed", exitCode: 0 }));
      const result = yield* run(
        updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "failed" } }),
      );
      expect(Result.isSuccess(result) ? result.success : result.failure).toMatchObject({
        status: "completed",
        exitCode: 0,
      });
    }),
  );
});

describe("a completion reported for a run", () => {
  it.effect("records no exit code when the caller names none", () =>
    Effect.gen(function* () {
      const { run, completions } = world(ownedRun({ status: "running" }));
      const result = yield* run(
        updateRun({ runId: "run_1", payload: { ownerUserId: "usr_a", status: "completed" } }),
      );
      expect(Result.isSuccess(result)).toBe(true);
      expect(completions).toEqual([{ id: "run_1", exitUnrecorded: true }]);
    }),
  );

  it.effect("answers a run that already failed as it settled", () =>
    Effect.gen(function* () {
      const { run, completions } = world(ownedRun({ status: "failed", errorMessage: "reaped" }));
      const result = yield* run(
        updateRun({
          runId: "run_1",
          payload: { ownerUserId: "usr_a", status: "completed", exitCode: 0 },
        }),
      );
      expect(completions).toEqual([]);
      expect(Result.isSuccess(result) ? result.success : result.failure).toMatchObject({
        status: "failed",
      });
    }),
  );
});
