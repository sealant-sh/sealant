/**
 * The exec recorder sends each command once. Connecting is retried while a daemon comes up; once
 * an exec is sent, a lost answer leaves whether the process started unknown, so it is never sent
 * again, and the run fails saying so. An exec run executed in its request runs its commands in
 * order, a nonzero exit as data, and an interruption sends no further command and fails the run.
 */
import { describe, expect, it } from "@effect/vitest";
import { RunRepo, RunRepoUnexpectedError } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import type { SealantSession } from "@sealant/workspaces";
import { Deferred, Duration, Effect, Exit, Fiber, Result, Stream } from "effect";

import {
  type DaemonEventInit,
  daemonEvent,
  exitedEvent,
  FAKE_CIPHER,
  FAKE_TARGET,
  fakeExecWorld,
  isChangesReading,
} from "./exec-run.fixture.js";
import { executeExecRun, produceExecRun, recordProcess } from "./exec-run.js";
import { TelemetrySink, type TelemetrySinkService } from "./sink/service.js";

const RUN = "run_exec";

const commandsOf = (args: readonly string[]) =>
  args.map((arg) => ({ executable: "check", args: [arg] }));

const runCommands = (world: ReturnType<typeof fakeExecWorld>) =>
  world.sent
    .filter((exec) => exec.executionId === RUN && !isChangesReading(exec))
    .map((exec) => exec.args);

/** The changes readings sent, each with the execution it was sent as. */
const readings = (world: ReturnType<typeof fakeExecWorld>) =>
  world.sent.filter(isChangesReading).map((exec) => exec.executionId);

/** A queued run's row, as the worker finds it. */
const queuedRun = (world: ReturnType<typeof fakeExecWorld>) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    yield* runs.createRun({
      id: RUN,
      workspaceId: "ws_1",
      ownerUserId: "usr_1",
      harnessId: "exec",
    });
  }).pipe(Effect.provide(world.layer));

const produce = (world: ReturnType<typeof fakeExecWorld>, args: readonly string[]) =>
  Effect.gen(function* () {
    yield* queuedRun(world);
    yield* produceExecRun(RUN, FAKE_TARGET, commandsOf(args)).pipe(Effect.provide(world.layer));
  });

describe("an exec whose answer is lost after it was sent", () => {
  // Live: the exec's retry policy waits on the real clock before it gives up.
  it.live("is sent once, the commands after it are not sent, and the run fails saying why", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ healthFailures: 2 });
      yield* produce(w, ["lost", "0"]);
      // Connecting was retried until the daemon answered; the exec was not.
      expect(w.healthReads()).toBe(3);
      expect(runCommands(w)).toEqual([["lost"]]);
      expect(w.row()).toMatchObject({
        status: "failed",
        errorMessage: `Run ${RUN}: command 1/2 was sent to the workspace and its answer was lost, so whether it started is unknown; it may still be running. It was not sent again.`,
      });
    }),
  );

  it.effect("is sent once when the daemon refuses it, and the run says nothing started", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      yield* produce(w, ["refused", "0"]);
      expect(runCommands(w)).toEqual([["refused"]]);
      expect(w.row()).toMatchObject({
        status: "failed",
        errorMessage: `Run ${RUN}: the workspace refused to start command 1/2 (daemon error 3); nothing was started.`,
      });
    }),
  );
});

type Bounds = { readonly budget: Duration.Input; readonly syncBackDeadline: Duration.Input };
const FULL_BOUNDS: Bounds = { budget: "30 minutes", syncBackDeadline: "30 seconds" };

/** The run and its commands' output, with its services still to provide. */
const executeAnswer = (
  args: readonly string[],
  bounds: Bounds = FULL_BOUNDS,
  keyConfigured = true,
  outputLimitBytes = 1024,
) =>
  executeExecRun({
    run: { id: RUN, workspaceId: "ws_1", ownerUserId: "usr_1", harnessId: "exec" },
    executor: {
      target: FAKE_TARGET,
      attemptId: "run_launch",
      launchCredentialInjections: [],
      ...(keyConfigured ? { credentialCipher: FAKE_CIPHER } : {}),
    },
    commands: commandsOf(args),
    ...bounds,
    outputLimitBytes,
  });

/** The run, with its services still to provide: a test can wrap one first. */
const executeRun = (args: readonly string[], bounds: Bounds = FULL_BOUNDS, keyConfigured = true) =>
  executeAnswer(args, bounds, keyConfigured).pipe(Effect.map((answer) => answer.run));

const execute = (
  world: ReturnType<typeof fakeExecWorld>,
  args: readonly string[],
  bounds: Bounds = FULL_BOUNDS,
  keyConfigured = true,
) => executeRun(args, bounds, keyConfigured).pipe(Effect.provide(world.layer));

const interruptedReason = `Run ${RUN} was interrupted before it completed: no further command was sent, and one already started may still be running.`;
const budgetReason = `Run ${RUN} ran past its budget: no further command was sent, and one already started may still be running.`;

describe("a command the daemon refuses after others ran", () => {
  it.effect("keeps the changes the earlier commands made, since nothing of it started", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ readExitCode: 0 });
      yield* produce(w, ["0", "refused", "0"]);
      expect(runCommands(w)).toEqual([["0"], ["refused"]]);
      expect(readings(w)).toEqual([RUN]);
      expect(w.row()).toMatchObject({
        status: "failed",
        errorMessage: `Run ${RUN}: the workspace refused to start command 2/3 (daemon error 3); nothing was started.`,
        changedFiles: [],
      });
    }),
  );

  it.effect("reads nothing when the answer was lost, since the process may still be writing", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ readExitCode: 0 });
      yield* produce(w, ["0", "lost"]);
      expect(readings(w)).toEqual([]);
      expect(w.row()).toMatchObject({ status: "failed", changedFiles: null });
    }),
  );
});

describe("an exec run executed in its request", () => {
  it.effect("runs its commands in order, a nonzero exit as data, and returns the settled run", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      const run = yield* execute(w, ["2", "0"]);
      expect(runCommands(w)).toEqual([["2"], ["0"]]);
      expect(w.steps).toEqual(["create", "claim", "completed", "sync-back"]);
      expect(run).toMatchObject({ id: RUN, status: "completed", exitCode: 0 });
    }),
  );

  it.effect(
    "sends no further command when interrupted, and fails the run without claiming it stopped",
    () =>
      Effect.gen(function* () {
        const w = fakeExecWorld();
        const fiber = Effect.runFork(execute(w, ["hang", "0"]));
        yield* Deferred.await(w.hanging);
        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        expect(Exit.hasInterrupts(exit)).toBe(true);
        expect(runCommands(w)).toEqual([["hang"]]);
        expect(w.epochs).toEqual([{ suspicious: true }]);
        expect(w.steps).toEqual(["create", "claim", "failed", "sync-back"]);
        expect(w.row()).toMatchObject({
          status: "failed",
          errorMessage: interruptedReason,
        });
      }),
  );
});

describe("what an exec run in its request answers with", () => {
  it.effect("each command's exit and what it printed, in order, the changes reading left out", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ prints: true });
      const { run, commands } = yield* executeAnswer(["2", "0"]).pipe(Effect.provide(w.layer));
      expect(run).toMatchObject({ status: "completed", exitCode: 0 });
      expect(commands).toEqual([
        { exitCode: 2, stdout: "2", stderr: "2 on stderr", truncated: false },
        { exitCode: 0, stdout: "0", stderr: "0 on stderr", truncated: false },
      ]);
    }),
  );

  it.effect("the first bytes of each stream past its limit, saying some were left out", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ prints: true });
      const { commands } = yield* executeAnswer(["12345"], FULL_BOUNDS, true, 3).pipe(
        Effect.provide(w.layer),
      );
      expect(commands).toEqual([
        { exitCode: 12_345, stdout: "123", stderr: "123", truncated: true },
      ]);
    }),
  );

  it.live("a command cut off by the budget with no exit, and no command it never sent", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      const { run, commands } = yield* executeAnswer(["hang", "0"], {
        budget: "300 millis",
        syncBackDeadline: "100 millis",
      }).pipe(Effect.provide(w.layer));
      expect(run).toMatchObject({ status: "failed", errorMessage: budgetReason });
      expect(commands).toEqual([{ exitCode: null, stdout: "", stderr: "", truncated: false }]);
    }),
  );
});

// Live: these hold the run to its budget on the wall clock, which the test clock would not move.
describe("an exec run in its request, against its budget", () => {
  const bounds = { budget: "300 millis", syncBackDeadline: "100 millis" } as const;

  it.live(
    "past its budget, with a sync-back that never answers, answers within the budget with the failed run",
    () =>
      Effect.gen(function* () {
        const w = fakeExecWorld({ syncBack: "hangs" });
        const started = Date.now();
        const run = yield* execute(w, ["hang", "0"], bounds);
        expect(Date.now() - started).toBeLessThan(300 + 100);
        expect(runCommands(w)).toEqual([["hang"]]);
        expect(w.steps).toEqual(["create", "claim", "failed", "sync-back", "sync-back stopped"]);
        expect(run).toMatchObject({ id: RUN, status: "failed", errorMessage: budgetReason });
      }),
  );

  it.live(
    "whose commands completed before the sync-back stalled answers with the completed run",
    () =>
      Effect.gen(function* () {
        const w = fakeExecWorld({ syncBack: "hangs" });
        const run = yield* execute(w, ["0"], bounds);
        expect(w.steps).toEqual(["create", "claim", "completed", "sync-back", "sync-back stopped"]);
        expect(run).toMatchObject({ id: RUN, status: "completed", exitCode: 0 });
      }),
  );
});

describe("the package's recorder surface", () => {
  it("names the framings and the in-request run, and keeps the recorder's helpers to itself", async () => {
    const telemetry = await import("./index.js");
    for (const name of ["captureChanges", "launchFailureMessage", "RECORD_BATCH_SIZE"]) {
      expect(telemetry).not.toHaveProperty(name);
    }
    for (const name of ["produceExecRun", "produceHarnessRun", "recordProcess", "executeExecRun"]) {
      expect(telemetry).toHaveProperty(name);
    }
  });
});

describe("the two retry policies", () => {
  // Live: the retry policies wait on the real clock between attempts.
  it.live("reads the changes again after a lost answer, and never sends a command again", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ readFailures: 2, readExitCode: 0 });
      yield* produce(w, ["0"]);
      expect(runCommands(w)).toEqual([["0"]]);
      expect(readings(w)).toEqual([RUN, RUN, RUN]);
      expect(w.row()).toMatchObject({ status: "completed", exitCode: 0 });
    }),
  );
});

describe("an exec run in its request whose record fails it", () => {
  const failureOf = (world: ReturnType<typeof fakeExecWorld>) =>
    Effect.gen(function* () {
      const answered = yield* Effect.result(execute(world, ["0"]));
      if (!Result.isFailure(answered)) throw new Error("expected a failure");
      return answered.failure;
    });

  it.effect("never answers with a running run when its outcome cannot be written", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ failTerminalWrites: true });
      expect(yield* failureOf(w)).toMatchObject({ _tag: "ExecRunUnsettledError", runId: RUN });
      expect(w.row()).toMatchObject({ status: "running" });
    }),
  );

  it.effect("says nothing ran when the run was never created", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ failCreate: true });
      expect(yield* failureOf(w)).toMatchObject({ _tag: "ExecRunNotCreatedError" });
      expect(w.sent).toEqual([]);
    }),
  );

  it.effect("says its commands ran when the settled run cannot be read back", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld({ failRead: true });
      expect(yield* failureOf(w)).toMatchObject({ _tag: "ExecRunUnreadableError", runId: RUN });
      expect(runCommands(w)).toEqual([["0"]]);
    }),
  );
});

describe("the credential sync-back after an exec run in its request", () => {
  it.effect("does not run without a credentials cipher, as the worker's helpers skip one", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      const bounds = { budget: "30 minutes", syncBackDeadline: "30 seconds" } as const;
      const run = yield* execute(w, ["0"], bounds, false);
      expect(run).toMatchObject({ status: "completed" });
      expect(w.steps).toEqual(["create", "claim", "completed"]);
    }),
  );
});

describe("an exec run in its request whose completion answer is lost", () => {
  it.effect("answers with the completed run, and never writes it off as failed", () =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      const run = yield* Effect.gen(function* () {
        const runs = yield* RunRepo;
        return yield* executeRun(["0"]).pipe(
          Effect.provideService(RunRepo, {
            ...runs,
            markRunCompleted: (input) =>
              runs.markRunCompleted(input).pipe(
                Effect.andThen(
                  Effect.fail(
                    new RunRepoUnexpectedError({
                      operation: "markRunCompleted",
                      message: "the answer was lost",
                      cause: 0,
                    }),
                  ),
                ),
              ),
          }),
        );
      }).pipe(Effect.provide(w.layer));
      expect(run).toMatchObject({ id: RUN, status: "completed", exitCode: 0 });
      expect(w.row()).toMatchObject({ status: "completed", errorMessage: null });
      expect(w.steps).not.toContain("failed");
    }),
  );
});

/** A boundary 300 ms slow: a database or telemetry call that stalls. */
const stall = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.sleep("300 millis").pipe(Effect.andThen(effect));

// Live: each answer is timed on the wall clock against the budget.
describe("an exec run in its request whose persistence stalls", () => {
  const BUDGET_MS = 60;
  /** What the timers may add on top of the budget. */
  const SLACK_MS = 40;
  const bounds: Bounds = { budget: Duration.millis(BUDGET_MS), syncBackDeadline: "10 millis" };

  /** The run with one boundary 300 ms slow, answered (success or failure) and timed. */
  const probe = (stalled: "create" | "read" | "settlement" | "closeEpoch", command: "0" | "hang") =>
    Effect.gen(function* () {
      const w = fakeExecWorld();
      const started = Date.now();
      const answered = yield* Effect.gen(function* () {
        const runs = yield* RunRepo;
        const sink = yield* TelemetrySink;
        return yield* executeRun([command], bounds, false).pipe(
          Effect.provideService(RunRepo, {
            ...runs,
            createRun: (input) =>
              stalled === "create" ? stall(runs.createRun(input)) : runs.createRun(input),
            getRunById: (id) =>
              stalled === "read" ? stall(runs.getRunById(id)) : runs.getRunById(id),
            markRunFailed: (input) =>
              stalled === "settlement"
                ? stall(runs.markRunFailed(input))
                : runs.markRunFailed(input),
          }),
          Effect.provideService(TelemetrySink, {
            ...sink,
            closeEpoch: (input) =>
              stalled === "closeEpoch" ? stall(sink.closeEpoch(input)) : sink.closeEpoch(input),
          }),
          Effect.result,
        );
      }).pipe(Effect.provide(w.layer));
      return { answered, elapsedMs: Date.now() - started, world: w };
    });

  it.live("answers within its budget when creating the run stalls, and sends nothing", () =>
    Effect.gen(function* () {
      const { answered, elapsedMs, world } = yield* probe("create", "0");
      expect(elapsedMs).toBeLessThan(BUDGET_MS + SLACK_MS);
      expect(answered).toMatchObject({ failure: { _tag: "ExecRunNotCreatedError" } });
      expect(world.sent).toEqual([]);
    }),
  );

  it.live("answers within its budget when reading the settled run back stalls", () =>
    Effect.gen(function* () {
      const { answered, elapsedMs } = yield* probe("read", "0");
      expect(elapsedMs).toBeLessThan(BUDGET_MS + SLACK_MS);
      expect(answered).toMatchObject({ failure: { _tag: "ExecRunUnreadableError", runId: RUN } });
    }),
  );

  it.live("answers within its budget when writing its failure stalls", () =>
    Effect.gen(function* () {
      const { answered, elapsedMs } = yield* probe("settlement", "hang");
      expect(elapsedMs).toBeLessThan(BUDGET_MS + SLACK_MS);
      expect(answered).toMatchObject({ failure: { _tag: "ExecRunUnsettledError", runId: RUN } });
    }),
  );

  it.live("answers within its budget, with the failed run, when closing its record stalls", () =>
    Effect.gen(function* () {
      const { answered, elapsedMs } = yield* probe("closeEpoch", "hang");
      expect(elapsedMs).toBeLessThan(BUDGET_MS + SLACK_MS);
      expect(answered).toMatchObject({
        success: { id: RUN, status: "failed", errorMessage: budgetReason },
      });
    }),
  );
});

/** The daemon's events on one connection, as sealantd sends them: every process's. */
const event = (
  sequence: number,
  init: {
    readonly processId?: string;
    readonly executionId?: string;
    readonly payload: NonNullable<DaemonEventInit["payload"]>;
  },
) =>
  daemonEvent({
    schemaVersion: 1,
    eventId: `evt_${String(sequence)}`,
    runtimeId: "rt_1",
    sequence: BigInt(sequence),
    ...init,
  });
const started = (sequence: number, processId: string, executionId?: string) =>
  event(sequence, {
    processId,
    ...(executionId === undefined ? {} : { executionId }),
    payload: {
      case: "processStarted",
      value: { pid: sequence, executable: "sh", args: ["-c", processId] },
    },
  });

describe("a process's record (SLNT-956)", () => {
  const record = (events: readonly ReturnType<typeof daemonEvent>[]) =>
    Effect.gen(function* () {
      const recorded: string[] = [];
      const sink = fakeService<TelemetrySinkService>({
        appendBatch: (input) =>
          Effect.sync(() => {
            recorded.push(...input.batch.map((normalized) => normalized.eventId));
            return input.batch;
          }),
        closeEpoch: () => Effect.void,
      });
      const { exitCode } = yield* recordProcess({
        session: fakeService<SealantSession>({ events: Stream.fromIterable(events) }),
        runId: RUN,
        runtimeId: "rt_1",
        processId: "proc_own",
        includeUntagged: true,
      }).pipe(Effect.provideService(TelemetrySink, sink));
      return { exitCode, recorded };
    }).pipe(Effect.runPromise);

  it("takes no other process's untagged events: another exec's changes reading is not its own", async () => {
    const { exitCode, recorded } = await record([
      event(1, { payload: { case: "runtimeHeartbeat", value: {} } }),
      // Another exec's changes reading, on a daemon that ran it untagged, before this command.
      started(2, "proc_reading"),
      exitedEvent("proc_reading", 0),
      started(3, "proc_own", RUN),
      // A third exec's command, tagged with its own run.
      started(4, "proc_other", "run_other"),
      { ...exitedEvent("proc_own", 7, RUN), eventId: "evt_own_exit" },
    ]);
    expect(exitCode).toBe(7);
    expect(recorded).toEqual(["evt_1", "evt_3", "evt_own_exit"]);
  });

  it("still takes its own process's untagged events, from a daemon that ignores execution_id", async () => {
    const { exitCode, recorded } = await record([
      started(1, "proc_reading"),
      started(2, "proc_own"),
      exitedEvent("proc_reading", 0),
      { ...exitedEvent("proc_own", 0), eventId: "evt_own_exit" },
    ]);
    expect(exitCode).toBe(0);
    expect(recorded).toEqual(["evt_2", "evt_own_exit"]);
  });
});
