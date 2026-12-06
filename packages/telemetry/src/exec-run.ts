/**
 * The exec recorder: execs a command over the sealantd control connection while draining its
 * telemetry into the {@link TelemetrySink} (bounded to that process, epoch bracketed and flagged
 * suspicious on a dropped bridge), reads the git diff, and marks the run completed or failed.
 *
 * Lives here, not in @sealant/workspaces, because it needs the sink, and this package already
 * depends on @sealant/workspaces: putting it there would be a dependency cycle.
 */
import {
  type CreateRunInput,
  type Run,
  type RunFileChange,
  RunRepo,
  type RunRepoService,
} from "@sealant/db";
import type { EventEnvelope } from "@sealant/runtime-protocol";
import {
  execInWorkspace,
  PROCESS_USER_CAPABILITY,
  type RunExecCommand,
  SealantControlError,
  SealantRuntime,
  type SealantSession,
  type SealantTarget,
  splitWorkingTreeChanges,
  syncBackWorkspaceCredentials,
  type SyncBackWorkspaceCredentialsInput,
  workingTreeChangesScript,
} from "@sealant/workspaces";
import {
  Cause,
  Clock,
  Context,
  Duration,
  Effect,
  Option,
  Result,
  Schedule,
  Schema,
  Stream,
} from "effect";

import {
  type CommandOutput,
  commandOutputBuffer,
  type CommandOutputBuffer,
} from "./command-output.js";
import type { TelemetrySinkConflictError } from "./errors.js";
import { normalizeEnvelope } from "./normalize.js";
import { TelemetrySink } from "./sink/service.js";

const WORKDIR = "/workspace/repo";
const RECORD_BATCH_SIZE = 256;
const RECORD_BATCH_WINDOW = "250 millis";
/**
 * Connecting and the health read only. The control transport can flake while a freshly launched
 * daemon comes up (socat bridge, WSS service endpoints). A command's exec never takes it: its
 * acceptance can be lost after the process started, and a second send would start it twice.
 */
export const DAEMON_CONNECT_RETRY = { schedule: Schedule.spaced("400 millis"), times: 10 };

/**
 * A read-only script run whole again (connect, exec, drain) after a lost answer: the changes
 * reading. Safe because a second run reads the same bytes and writes nothing a user owns.
 */
const IDEMPOTENT_READ_RETRY = { schedule: Schedule.spaced("400 millis"), times: 10 };

const parseNameStatus = (output: string): RunFileChange[] => {
  const files: RunFileChange[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    const parts = trimmed.split(/\s+/);
    const code = parts[0] ?? "";
    const change: RunFileChange["change"] = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "deleted"
        : code.startsWith("R")
          ? "renamed"
          : "modified";
    const path = parts.slice(1).join(" ");
    if (path.length > 0) {
      files.push({ path, change });
    }
  }
  return files;
};

/**
 * Runs a script with `sh -c`, not as a login shell. The changes script needs only git and coreutils
 * on the image's own PATH, which every managed image and the custom-base contract provide, and it
 * prints the same bytes either way. A login shell sources `/etc/profile` and `/etc/profile.d` first:
 * in an Arch workspace image `sh -lc true` took 14 ms against 4 ms for `sh -c true` (2026-10-06),
 * and this runs after every exec, before the run is marked finished. It runs as part of `runId`:
 * the daemon stamps the run on its events, so no other run's record takes it for its own.
 */
const shellExec = (runId: string, target: SealantTarget, script: string) =>
  execInWorkspace(target, {
    executable: "sh",
    args: ["-c", script],
    cwd: WORKDIR,
    executionId: runId,
  }).pipe(Effect.retry(IDEMPOTENT_READ_RETRY));

/**
 * The executor the run reached does not report `exec.user`: a daemon without it ignores `user` and
 * would start the process as root, so nothing is started. The API checked the executor it saw; this
 * holds when the run reaches another one (a restart in between).
 */
export class ProcessUserUnavailableError extends Schema.TaggedError<ProcessUserUnavailableError>()(
  "ProcessUserUnavailableError",
  { message: Schema.String },
) {}

/**
 * An exec was sent and no acceptance came back. With `refusedCode` the daemon refused it and nothing
 * started; without, its answer was lost, so whether the process started is unknown.
 */
export class ExecLaunchFailedError extends Schema.TaggedError<ExecLaunchFailedError>()(
  "ExecLaunchFailedError",
  { runId: Schema.String, refusedCode: Schema.optional(Schema.Number) },
) {}

/** Why the run failed, naming what was sent (`command 2/3`) and nothing it carried. */
const launchFailureMessage = (error: ExecLaunchFailedError, what: string) =>
  error.refusedCode === undefined
    ? `Run ${error.runId}: ${what} was sent to the workspace and its answer was lost, so whether it started is unknown; it may still be running. It was not sent again.`
    : `Run ${error.runId}: the workspace refused to start ${what} (daemon error ${String(error.refusedCode)}); nothing was started.`;

/**
 * How long closing a process's record may wait. The worker waits for it; an exec run in its
 * request bounds it inside its budget.
 */
const EpochCloseBound = Context.Reference<Duration.Duration>(
  "@sealant/telemetry/exec-run/EpochCloseBound",
  {
    defaultValue: () => Duration.infinity,
  },
);

/**
 * Records one process into its run's record: the run's events, and with `includeUntagged` the
 * daemon's untagged ones too, up to the process's exit, batched into the sink. The epoch then
 * closes, suspicious when the exit was not seen. `exitCode` is undefined when the exit was not
 * seen (and -1 when the daemon reported none); `bound` ends the recording, never the process.
 * With `output`, the process's own events are also kept there as they are recorded.
 */
export const recordProcess = (input: {
  readonly session: SealantSession;
  readonly runId: string;
  readonly runtimeId: string;
  readonly processId: string;
  readonly includeUntagged: boolean;
  readonly bound?: Duration.Input;
  readonly output?: CommandOutputBuffer;
}) =>
  Effect.gen(function* () {
    const sink = yield* TelemetrySink;
    const { runId, runtimeId, processId } = input;
    const isExit = (event: EventEnvelope) =>
      event.payload.case === "processExited" && event.processId === processId;
    let exitCode: number | undefined;
    const drain = input.session.events.pipe(
      // The daemon sends every connection every event, so this filter is what keeps the record
      // the run's own. Events tagged with a DIFFERENT execution (another exec run, an SSH session)
      // belong to that run; the telemetry worker's full-stream ingester attributes them there.
      // Untagged events are taken, with `includeUntagged`, only when no process or this one made
      // them: daemon events (boot, heartbeats), and this process's own on a daemon that ignores
      // execution_id. An untagged process of someone else's (another exec's changes reading)
      // never is: in an exec run's record it read as the run's own command, and a caller was
      // handed its output (SLNT-956).
      Stream.filter(
        (event) =>
          event.executionId === runId ||
          (input.includeUntagged &&
            event.executionId === undefined &&
            (event.processId === undefined || event.processId === processId)),
      ),
      Stream.takeUntil(isExit),
      Stream.tap((event) =>
        Effect.sync(() => {
          input.output?.take(event);
          if (event.payload.case === "processExited" && isExit(event)) {
            exitCode = event.payload.value.exitCode ?? -1;
          }
        }),
      ),
      Stream.groupedWithin(RECORD_BATCH_SIZE, RECORD_BATCH_WINDOW),
      Stream.mapEffect((batch) =>
        sink.appendBatch({ runId, runtimeId, batch: Array.from(batch).map(normalizeEnvelope) }),
      ),
      Stream.runDrain,
    );
    const drained = yield* (
      input.bound === undefined ? drain : Effect.timeout(drain, input.bound)
    ).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const bound = yield* EpochCloseBound;
          yield* Effect.interruptible(
            sink.closeEpoch({
              runId,
              runtimeId,
              closeReason: exitCode === undefined ? "transport-close" : "stream-end",
              suspicious: exitCode === undefined,
            }),
          ).pipe(
            Effect.timeout(bound),
            Effect.ignore({ log: "Warn", message: "The run's telemetry epoch did not close" }),
          );
        }),
      ),
      Effect.result,
    );
    return { exitCode, drained };
  });

/**
 * Where an exec run in its request keeps what each command printed, in order: every command that
 * started, with what it printed until its exit or until the run stopped waiting.
 */
interface CommandOutputs {
  readonly limitBytes: number;
  readonly commands: CommandOutput[];
}

/**
 * Execs the harness and records its telemetry, bounded to the harness process. Returns the exit
 * code. With `user`, the daemon starts the process as that Linux user (`ExecArgs.user`), and only a
 * daemon that reports `exec.user` is asked to (one capabilities read on the same connection).
 * With `outputs`, what the process printed is kept there too.
 */
export const captureRun = (
  runId: string,
  target: SealantTarget,
  command: RunExecCommand,
  user?: string,
  outputs?: CommandOutputs,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const runtime = yield* SealantRuntime;
      const sink = yield* TelemetrySink;

      const { session, runtimeId } = yield* runtime.connect(target).pipe(
        Effect.flatMap((connected) =>
          Effect.gen(function* () {
            const health = yield* connected.health;
            if (user !== undefined) {
              const capabilities = yield* connected.capabilities;
              if (!capabilities.supports.includes(PROCESS_USER_CAPABILITY)) {
                return yield* new ProcessUserUnavailableError({
                  message: `The workspace's sealantd doesn't run processes as another user (it does not report ${PROCESS_USER_CAPABILITY}), so nothing was started as '${user}'.`,
                });
              }
            }
            return { session: connected, runtimeId: health.runtimeId };
          }),
        ),
        Effect.retry({
          ...DAEMON_CONNECT_RETRY,
          while: (error) => !(error instanceof ProcessUserUnavailableError),
        }),
      );
      const accepted = yield* session
        .exec({
          executable: command.executable,
          args: [...command.args],
          // The run id doubles as the daemon execution id: sealantd stamps it on every event
          // this exec produces, which is what lets ingest attribute them to THIS run (and lets
          // concurrent executions — e.g. an SSH session — keep their events out of it).
          executionId: runId,
          cwd: command.cwd ?? WORKDIR,
          stdin: false,
          ...(user === undefined ? {} : { user }),
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ExecLaunchFailedError({
                runId,
                ...(error instanceof SealantControlError ? { refusedCode: error.code } : {}),
              }),
          ),
        );

      yield* sink.openEpoch({ runId, runtimeId, schemaVersion: 0 });
      const output =
        outputs === undefined
          ? undefined
          : commandOutputBuffer(accepted.processId, outputs.limitBytes);
      const { exitCode, drained } = yield* recordProcess({
        session,
        runId,
        runtimeId,
        processId: accepted.processId,
        includeUntagged: true,
        ...(output === undefined ? {} : { output }),
      }).pipe(
        // Kept however the recording ends: a command cut off by the budget printed what it did.
        Effect.ensuring(
          Effect.sync(() => {
            if (output !== undefined) outputs?.commands.push(output.settle());
          }),
        ),
      );
      if (Result.isFailure(drained)) return yield* Effect.fail(drained.failure);
      return exitCode ?? -1;
    }),
  );

/**
 * Captures what the run changed (shared by both framings): the working tree against HEAD, staged
 * in a throwaway index so the repository's own index — the user's git state — is never written.
 * A reading that failed (the script exited nonzero) is no reading: the run's diff and changed
 * files stay unrecorded (null), never an empty change that reads as "nothing changed".
 */
const captureChanges = (runId: string, target: SealantTarget) =>
  Effect.gen(function* () {
    const output = yield* shellExec(runId, target, workingTreeChangesScript());
    if (output.exitCode !== 0) {
      yield* Effect.logWarning(
        `Run ${runId}: reading its changes failed (the working-tree reading exited ${String(output.exitCode)}); recorded as failed.`,
      );
      return { changesReadFailed: true };
    }
    const { diff, nameStatus } = splitWorkingTreeChanges(output.stdout);
    return { diff, changedFiles: parseNameStatus(nameStatus) };
  });

/**
 * The run's record could not take one of its events: the log holds a different event at its id or
 * position. Its output is not all recorded, so the run fails, saying why.
 */
export const recordConflictMessage = (error: TelemetrySinkConflictError) =>
  `The run's record could not take its events: ${error.message}.`;

/**
 * EXEC (check-run) framing: every command executes in order regardless of exit codes — a nonzero
 * exit is a check DATUM (`base fails · head passes · revert fails`), not an execution failure. The
 * run completes iff every command executed and was recorded (its `exitCode` is the LAST command's;
 * per-command codes live in the record's `processExited` events). It fails only when the machinery
 * broke — a command that never reported an exit code means the recording cannot be trusted.
 */
export const produceExecRun = (
  runId: string,
  target: SealantTarget,
  commands: readonly RunExecCommand[],
  user?: string,
  outputs?: CommandOutputs,
) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    let lastExitCode = 0;
    for (const [index, command] of commands.entries()) {
      const captured = yield* captureRun(runId, target, command, user, outputs).pipe(
        Effect.catchTag("ProcessUserUnavailableError", (error) =>
          runs.markRunFailed({ id: runId, errorMessage: error.message }).pipe(Effect.as(undefined)),
        ),
        // A refused command started nothing, so what the ones before it changed is read as on a
        // conflict; after a lost answer the process may still be writing, so nothing is read.
        Effect.catchTag("ExecLaunchFailedError", (error) =>
          Effect.gen(function* () {
            const changes =
              error.refusedCode === undefined ? {} : yield* captureChanges(runId, target);
            yield* runs.markRunFailed({
              id: runId,
              errorMessage: launchFailureMessage(error, `command ${index + 1}/${commands.length}`),
              ...changes,
            });
            return undefined;
          }),
        ),
        // The commands after it do not run; what the ones before it changed is still the run's.
        Effect.catchTag("TelemetrySinkConflictError", (error) =>
          Effect.gen(function* () {
            const changes = yield* captureChanges(runId, target);
            yield* runs.markRunFailed({
              id: runId,
              errorMessage: `Command ${index + 1}/${commands.length} (${command.executable}): ${recordConflictMessage(error)} Check run aborted.`,
              ...changes,
            });
            return undefined;
          }),
        ),
      );
      if (captured === undefined) return;
      const exitCode = captured;
      if (exitCode === -1) {
        yield* runs.markRunFailed({
          id: runId,
          errorMessage: `Command ${index + 1}/${commands.length} (${command.executable}) ended without an exit code (transport closed or killed); check run aborted.`,
        });
        return;
      }
      lastExitCode = exitCode;
    }
    const changes = yield* captureChanges(runId, target);
    yield* runs.markRunCompleted({ id: runId, exitCode: lastExitCode, ...changes });
  });

/** HARNESS framing: one command; a nonzero exit marks the run failed. */
export const produceHarnessRun = (runId: string, target: SealantTarget, command: RunExecCommand) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const captured = yield* captureRun(runId, target, command).pipe(
      Effect.catchTag("TelemetrySinkConflictError", Effect.succeed),
      Effect.catchTag("ExecLaunchFailedError", (error) =>
        runs
          .markRunFailed({ id: runId, errorMessage: launchFailureMessage(error, "the harness") })
          .pipe(Effect.as(undefined)),
      ),
    );
    if (captured === undefined) return;
    const changes = yield* captureChanges(runId, target);
    if (typeof captured !== "number") {
      yield* runs.markRunFailed({
        id: runId,
        errorMessage: recordConflictMessage(captured),
        ...changes,
      });
      return;
    }
    const exitCode = captured;
    yield* exitCode === 0
      ? runs.markRunCompleted({ id: runId, exitCode: 0, ...changes })
      : runs.markRunFailed({ id: runId, exitCode, ...changes });
  });

/** A claimed run: where its processes run, and what its credential sync-back reads afterwards. */
export interface ClaimedRun extends Omit<SyncBackWorkspaceCredentialsInput, "credentialCipher"> {
  readonly runId: string;
  readonly credentialCipher?: SyncBackWorkspaceCredentialsInput["credentialCipher"];
}

/** The run's row was never written: nothing ran, so asking again is safe. */
export class ExecRunNotCreatedError extends Schema.TaggedError<ExecRunNotCreatedError>()(
  "ExecRunNotCreatedError",
  {},
) {}

/** The run's outcome could not be written, so its row is not settled; its commands may have run. */
export class ExecRunUnsettledError extends Schema.TaggedError<ExecRunUnsettledError>()(
  "ExecRunUnsettledError",
  { runId: Schema.String },
) {}

/** The run settled, and could not be read back; its commands may have run. */
export class ExecRunUnreadableError extends Schema.TaggedError<ExecRunUnreadableError>()(
  "ExecRunUnreadableError",
  { runId: Schema.String },
) {}

/** What went wrong, by tag only: a cause's messages can carry a daemon's or a database's words. */
const causeTags = (cause: Cause.Cause<unknown>) =>
  cause.reasons
    .map((reason) =>
      Cause.isFailReason(reason)
        ? reason.error instanceof Error
          ? reason.error.name
          : "error"
        : Cause.isDieReason(reason)
          ? "defect"
          : "interrupt",
    )
    .join(", ");

/** Writes that a run stopped short; a write that fails leaves the run unsettled, and says so. */
const failStoppedRun = (
  runs: RunRepoService,
  runId: string,
  cause: Cause.Cause<unknown>,
  bound: Duration.Duration = Duration.infinity,
) =>
  runs.markRunFailed({ id: runId, errorMessage: stoppedShortReason(runId, cause) }).pipe(
    Effect.tapCause((writeCause) =>
      Effect.logError(
        `Run ${runId}: its failure could not be recorded (${causeTags(writeCause)}).`,
      ),
    ),
    Effect.mapError(() => new ExecRunUnsettledError({ runId })),
    Effect.timeoutOrElse({
      duration: bound,
      orElse: () => Effect.fail(new ExecRunUnsettledError({ runId })),
    }),
  );

const isTerminal = (run: Run) =>
  run.status === "completed" || run.status === "failed" || run.status === "cancelled";

/** A run that stopped short of its outcome: why, as its record says it. */
const stoppedShortReason = (runId: string, cause: Cause.Cause<unknown>) =>
  Cause.hasInterruptsOnly(cause)
    ? `Run ${runId} was interrupted before it completed: no further command was sent, and one already started may still be running.`
    : Cause.findErrorOption(cause).pipe(
          Option.exists((error) => error instanceof ExecBudgetExceeded),
        )
      ? `Run ${runId} ran past its budget: no further command was sent, and one already started may still be running.`
      : "Run execution failed before completion.";

/**
 * Runs a claimed run's work so that every way out moves the run off `running`, a defect included,
 * and the credential sync-back runs on each: the CLIs may have rotated their session files even
 * when the run failed, and it never fails. An interruption sends no further command, and says a
 * process already started may still be running: it is not stopped. A failure whose record cannot
 * be written fails with `ExecRunUnsettledError`, never passing for a settled run.
 */
export const settleClaimedRun = <E, R>(run: ClaimedRun, produce: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    yield* produce.pipe(
      Effect.catchCause((cause) =>
        failStoppedRun(runs, run.runId, cause).pipe(Effect.andThen(Effect.failCause(cause))),
      ),
      Effect.ensuring(syncBack(run)),
    );
  });

const syncBack = (run: ClaimedRun) =>
  syncBackWorkspaceCredentials({
    attemptId: run.attemptId,
    target: run.target,
    launchCredentialInjections: run.launchCredentialInjections,
    credentialCipher: run.credentialCipher,
  });

class ExecBudgetExceeded extends Schema.TaggedError<ExecBudgetExceeded>()(
  "ExecBudgetExceeded",
  {},
) {}

/**
 * An exec run executed in the caller's own fiber (an API request) rather than queued: the run is
 * created and claimed, its commands run in order with the worker's recording, and the settled run
 * is returned, completed or failed, a run past its budget too. Its commands live only in this
 * fiber, and each reaches only its own exec, never a later command, the changes reading or the
 * credential sync-back.
 *
 * `budget` is one deadline for the whole of it: creating the run, the commands, the record's
 * close, writing a failure, the credential sync-back (`syncBackDeadline`) and reading the run back.
 * Each write, read and close waits at most a tenth of the budget (ten seconds at most), and the
 * commands get what those leave; once that is spent no command is sent. A write that does not
 * finish in time answers as the run's state is then known: not created (nothing ran), unsettled,
 * or unreadable. A client that goes away or an API that stops fails the run as the budget does.
 *
 * With the run comes what each command that started printed, the first `outputLimitBytes` of its
 * stdout and of its stderr, so a caller of a short command needs no read of the record.
 */
export const executeExecRun = (input: {
  readonly run: CreateRunInput;
  readonly executor: Omit<ClaimedRun, "runId">;
  readonly commands: readonly RunExecCommand[];
  readonly user?: string;
  readonly budget: Duration.Input;
  readonly syncBackDeadline: Duration.Input;
  readonly outputLimitBytes: number;
}) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const id = input.run.id;
    const outputs: CommandOutputs = { limitBytes: input.outputLimitBytes, commands: [] };
    const budgetMs = Duration.toMillis(input.budget);
    const syncBackDeadline = Duration.fromInputUnsafe(input.syncBackDeadline);
    const step = Duration.millis(Math.min(10_000, budgetMs / 10));
    // After the commands: the record's close, a failure's write, the sync-back, the read back.
    const tailMs = 3 * Duration.toMillis(step) + Duration.toMillis(syncBackDeadline);
    const commandsEnd = (yield* Clock.currentTimeMillis) + budgetMs - tailMs;
    const untilCommandsEnd = Effect.map(Clock.currentTimeMillis, (now) =>
      Duration.millis(Math.max(0, commandsEnd - now)),
    );

    const create = untilCommandsEnd.pipe(
      Effect.flatMap((left) =>
        runs.createRun(input.run).pipe(
          Effect.timeoutOrElse({
            duration: Duration.min(step, left),
            orElse: () => Effect.fail(new ExecRunNotCreatedError()),
          }),
        ),
      ),
      Effect.tapCause((cause) =>
        Effect.logError(`An exec run was not created (${causeTags(cause)}); nothing ran.`, cause),
      ),
      Effect.mapError(() => new ExecRunNotCreatedError()),
    );
    const produce = Effect.gen(function* () {
      const left = yield* untilCommandsEnd;
      if (Duration.isZero(left)) return yield* new ExecBudgetExceeded();
      yield* Effect.gen(function* () {
        const claim = yield* runs.claimRunForExec({ id });
        if (claim.outcome !== "claimed") {
          return yield* Effect.die(`Run ${id} was claimed elsewhere; it is on no queue.`);
        }
        yield* produceExecRun(id, input.executor.target, input.commands, input.user, outputs);
      }).pipe(
        Effect.provideService(EpochCloseBound, step),
        Effect.timeoutOrElse({
          duration: left,
          orElse: () => Effect.fail(new ExecBudgetExceeded()),
        }),
      );
    });

    // Only the moment between the run's creation and installing what settles it is
    // uninterruptible: a run never stays queued. Every wait around it is bounded and interruptible.
    yield* Effect.uninterruptibleMask((restore) =>
      restore(create).pipe(
        Effect.andThen(
          restore(produce).pipe(
            Effect.catchCause((cause) =>
              failStoppedRun(runs, id, cause, step).pipe(
                Effect.andThen(
                  Cause.hasInterrupts(cause)
                    ? Effect.interrupt
                    : Cause.hasDies(cause)
                      ? // A defect is a bug: log all of it, its stack included.
                        Effect.logError(
                          `Run ${id} failed before completion (${causeTags(cause)}).`,
                          cause,
                        )
                      : Effect.logWarning(
                          `Run ${id} failed before completion (${causeTags(cause)}).`,
                        ),
                ),
              ),
            ),
            // Without a credentials key there is nothing to seal a rotated login with.
            Effect.ensuring(
              input.executor.credentialCipher === undefined
                ? Effect.void
                : Effect.interruptible(syncBack({ ...input.executor, runId: id })).pipe(
                    Effect.timeout(syncBackDeadline),
                    Effect.catchTag("TimeoutError", () =>
                      Effect.logWarning(
                        `Run ${id}: its credential sync-back ran past its deadline.`,
                      ),
                    ),
                  ),
            ),
          ),
        ),
      ),
    );
    const run = yield* runs.getRunById(id).pipe(
      Effect.timeoutOrElse({
        duration: step,
        orElse: () => Effect.fail(new ExecRunUnreadableError({ runId: id })),
      }),
      Effect.tapCause((cause) =>
        Effect.logError(`Run ${id} settled and could not be read back (${causeTags(cause)}).`),
      ),
      Effect.mapError(() => new ExecRunUnreadableError({ runId: id })),
    );
    if (run === undefined) return yield* new ExecRunUnreadableError({ runId: id });
    if (!isTerminal(run)) return yield* new ExecRunUnsettledError({ runId: id });
    return { run, commands: outputs.commands } satisfies ExecRunAnswer;
  });

/** A settled exec run in its request, and what each of its commands that started printed. */
export interface ExecRunAnswer {
  readonly run: Run;
  readonly commands: readonly CommandOutput[];
}
