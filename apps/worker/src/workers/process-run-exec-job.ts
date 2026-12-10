import { randomUUID } from "node:crypto";

/**
 * The run-exec job: claims the run (from its dispatch, or for an older API's queued command),
 * resolves the workspace's runtime, and hands the run to its framing. The exec recorder, with the exec and harness framings, lives in @sealant/telemetry, so
 * the API can run an exec in its own request with the same recording; the dotfiles framing stays
 * here.
 */
import type { CredentialCipherService } from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  type RunExecClaim,
  RunExecDispatchRepo,
  type RunExecDispatchRepoError,
  RunRepo,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  ConnectedAccountSyncRepo,
} from "@sealant/db";
import { logFailure } from "@sealant/observability";
import {
  DAEMON_CONNECT_RETRY,
  produceExecRun,
  produceHarnessRun,
  recordConflictMessage,
  recordProcess,
  settleClaimedRun,
  TelemetrySink,
  TelemetrySinkConflictError,
} from "@sealant/telemetry";
import {
  attachedExitEnded,
  buildDotfilesCleanupScript,
  DaemonProcessId,
  DaemonSignals,
  dotfilesStagePath,
  liveDotfilesStageChannel,
  liveProcessUserChannel,
  parseRunExecDispatchPayload,
  processUserCheckOutcome,
  runExecDispatchKinds,
  type DotfilesStageChannel,
  type ProcessUserChannel,
  type RunDotfilesApply,
  type RunExecCommand,
  SealantRuntime,
  describeUnaddressableRuntimeInstance,
  sealantTargetForRuntimeInstance,
  type SealantTargetDerivationOptions,
  type SealantTarget,
} from "@sealant/workspaces";
import { Cause, Clock, Duration, Effect, Result, Schema, type Tracer } from "effect";

/** How long `dotfiles.apply` may take to answer: the clone and the apply, not the bootstrap. */
/** A run-exec job could not start its run: the run, its workspace or its executor is missing. */
export class RunExecJobError extends Schema.TaggedError<RunExecJobError>()("RunExecJobError", {
  message: Schema.String,
}) {}

const DOTFILES_APPLY_TIMEOUT = Duration.minutes(10);
/** How long a bootstrap (`./install.sh`) may run before it is stopped and its run fails. */
const DOTFILES_BOOTSTRAP_TIMEOUT = Duration.minutes(30);
/**
 * How long removing the staged archives, or closing the run's epoch, may take once the run is
 * ending. Both can run while the job is being interrupted (a shutdown), which must not hang on a
 * workspace or database that does not answer.
 */
const DOTFILES_CLEANUP_TIMEOUT = Duration.minutes(1);

export interface ProcessRunExecJobOptions {
  readonly runId: string;
  /** HARNESS framing: one invocation; a nonzero exit marks the run failed. */
  readonly command?: RunExecCommand;
  /**
   * EXEC (check-run) framing: an ordered list; every command executes regardless of exit codes
   * (exit codes are check DATA) and the run completes iff all of them executed and were recorded.
   */
  readonly commands?: readonly RunExecCommand[];
  /** DOTFILES framing: a person's dotfiles applied as their user, the bootstrap recorded. */
  readonly dotfiles?: RunDotfilesApply;
  /** EXEC framing only: every command runs as this Linux user (the API checked the executor). */
  readonly user?: string;
  /** With `user`: the executor (its launch run id) the API checked the user against. */
  readonly checkedExecutorRunId?: string;
  /** For tests: how the user is checked again on another executor (default: the live channel). */
  readonly processUserChannel?: ProcessUserChannel;
  /**
   * Decrypt/encrypt for connected-account credentials; undefined when SEALANT_CREDENTIALS_KEY is
   * not configured. Only exercised by the best-effort credential sync-backs (codex auth.json,
   * claude session .credentials.json) after the run.
   */
  readonly credentialCipher?: CredentialCipherService;
  /** How this worker reaches each runtime family (client TLS for Kubernetes). */
  readonly targetOptions?: SealantTargetDerivationOptions;
  /** The delivery's span (`sealant.job.process`): the run's execution is traced beneath it. */
  readonly parentSpan?: Tracer.AnySpan;
}

const resolveRuntimeTarget = (runId: string, targetOptions: SealantTargetDerivationOptions) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const workspaces = yield* WorkspaceRepo;
    const runtimeInstances = yield* WorkspaceRuntimeInstanceRepo;

    const run = yield* runs.getRunById(runId);
    if (run === undefined) {
      return yield* Effect.fail(new RunExecJobError({ message: `Run not found: ${runId}` }));
    }
    const workspace = yield* workspaces.getWorkspaceById(run.workspaceId);
    if (workspace === undefined || workspace.latestRunId === null) {
      return yield* Effect.fail(
        new RunExecJobError({
          message: `Workspace ${run.workspaceId} has no active attempt for run ${runId}.`,
        }),
      );
    }
    const instance = yield* runtimeInstances.getRuntimeInstanceByRunId(workspace.latestRunId);
    if (instance === undefined) {
      return yield* Effect.fail(
        new RunExecJobError({
          message: `Workspace ${run.workspaceId} has no runtime instance for run ${runId}.`,
        }),
      );
    }
    const target = sealantTargetForRuntimeInstance(instance, targetOptions);
    if (target === undefined) {
      return yield* Effect.fail(
        new RunExecJobError({
          message: `Workspace ${run.workspaceId} is not reachable for run ${runId}: ${describeUnaddressableRuntimeInstance(instance, targetOptions)}.`,
        }),
      );
    }
    // attemptId keys the stored attempt snapshot, from which the sync-back re-derives the launch
    // blueprint (and thus the workspace's connected-account refs). The instance row additionally
    // carries the launch-time injection shapes; null (legacy rows) means "nothing file-injected".
    return {
      target,
      attemptId: workspace.latestRunId,
      launchCredentialInjections: instance.launchCredentialInjections ?? [],
    };
  });

/**
 * The API's check of a process user, made again on the executor the run reached: why the run must
 * not start, or `undefined` when it may. No answer is a refusal too.
 */
const recheckProcessUser = (target: SealantTarget, user: string, channel: ProcessUserChannel) =>
  channel.check(target, user).pipe(
    Effect.timeout(Duration.seconds(30)),
    Effect.result,
    Effect.map((answered): string | undefined => {
      const prefix = `The run reached another executor than the one '${user}' was checked on, and`;
      if (Result.isFailure(answered)) {
        return `${prefix} that executor did not answer the check again; nothing was started.`;
      }
      const outcome = processUserCheckOutcome(answered.success);
      if (outcome === "ok") return undefined;
      if (outcome === "unanswered") {
        return `${prefix} that executor did not confirm the check (it ${attachedExitEnded(answered.success)}); nothing was started.`;
      }
      return `${prefix} there it is refused (${outcome.detail}); nothing was started.`;
    }),
  );

export interface DotfilesRunOptions {
  /** For tests; defaults to the live channel (the staged archives' cleanup). */
  readonly stageChannel?: DotfilesStageChannel;
  /** For tests; defaults to `DOTFILES_APPLY_TIMEOUT`. */
  readonly applyTimeout?: Duration.Input;
  /** For tests; defaults to `DOTFILES_BOOTSTRAP_TIMEOUT`. */
  readonly bootstrapTimeout?: Duration.Input;
}

/**
 * DOTFILES framing (docs/connected-accounts-design.md §6g): `dotfiles.apply` as the person's user,
 * with the run's id as the execution, so the bootstrap's process (`./install.sh`, started by the
 * daemon as that user once every file is applied) is recorded in this run: its `processStarted`
 * says the files are applied, its output and exit are the run's. The staged archives are removed
 * once the daemon answers. The run completes, with the bootstrap's exit code (0 without one), iff
 * the files were applied and the bootstrap's exit was recorded; it fails, with the daemon's words,
 * when the apply was refused or did not answer, and when the bootstrap ran past its bound (it is
 * stopped) or its exit went unobserved. Nothing of the worktree changed, so no changes are read.
 */
export const produceDotfilesRun = (
  runId: string,
  target: SealantTarget,
  dotfiles: RunDotfilesApply,
  options: DotfilesRunOptions = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const runs = yield* RunRepo;
      const runtime = yield* SealantRuntime;
      const sink = yield* TelemetrySink;
      const stageChannel = options.stageChannel ?? liveDotfilesStageChannel;

      const { session, runtimeId } = yield* runtime.connect(target).pipe(
        Effect.flatMap((connected) =>
          Effect.map(connected.health, (health) => ({
            session: connected,
            runtimeId: health.runtimeId,
          })),
        ),
        Effect.retry(DAEMON_CONNECT_RETRY),
      );
      yield* sink.openEpoch({ runId, runtimeId, schemaVersion: 0 });
      // Closed once: by the path that settles the run, by the bootstrap's recording, or, when the
      // run ends any other way (a defect, a shutdown interrupting it), by this scope's finalizer.
      let epochClosed = false;
      const close = (closeReason: "stream-end" | "transport-close", suspicious: boolean) =>
        Effect.suspend(() => {
          if (epochClosed) return Effect.void;
          epochClosed = true;
          return Effect.interruptible(
            sink.closeEpoch({ runId, runtimeId, closeReason, suspicious }),
          ).pipe(
            Effect.timeout(DOTFILES_CLEANUP_TIMEOUT),
            Effect.ignore({ log: "Warn", message: "The run's telemetry epoch did not close" }),
          );
        });
      yield* Effect.addFinalizer(() => close("transport-close", true));

      // Only the directory the API staged for this run is ever removed.
      const staged =
        dotfiles.archiveDir !== undefined && dotfiles.archiveDir === dotfilesStagePath(runId);
      const applied = yield* session
        .dotfilesApply({
          user: dotfiles.user,
          ...(dotfiles.repository === undefined ? {} : { repository: dotfiles.repository }),
          ...(dotfiles.archiveDir === undefined ? {} : { archiveDir: dotfiles.archiveDir }),
          executionId: runId,
        })
        .pipe(
          Effect.timeout(options.applyTimeout ?? DOTFILES_APPLY_TIMEOUT),
          Effect.result,
          // However the apply ends (answered, refused, a defect, or interrupted by a shutdown),
          // the staged archives do not stay on the workspace.
          Effect.ensuring(
            staged
              ? Effect.interruptible(
                  stageChannel.run(target, buildDotfilesCleanupScript(runId)),
                ).pipe(
                  Effect.timeout(DOTFILES_CLEANUP_TIMEOUT),
                  Effect.catchCause((cause) =>
                    Effect.logWarning(`Run ${runId}: the staged dotfiles were not removed.`, cause),
                  ),
                )
              : Effect.void,
          ),
        );

      if (Result.isFailure(applied)) {
        yield* close("stream-end", false);
        const failure = applied.failure;
        const why = Cause.isTimeoutError(failure)
          ? "the workspace did not answer within 10 minutes"
          : failure.message;
        yield* runs.markRunFailed({
          id: runId,
          errorMessage: `The dotfiles were not applied as ${dotfiles.user}: ${why}`,
        });
        return;
      }
      if (applied.success.home !== dotfiles.home) {
        // The passwd entry changed between the API's check and the apply.
        yield* close("stream-end", false);
        yield* runs.markRunFailed({
          id: runId,
          errorMessage: `The dotfiles were applied as ${dotfiles.user} into ${applied.success.home}, which is no longer ${dotfiles.home}.`,
        });
        return;
      }
      const bootstrap = applied.success.bootstrap;
      if (bootstrap === undefined) {
        yield* close("stream-end", false);
        yield* runs.markRunCompleted({ id: runId, exitCode: 0 });
        return;
      }

      // Only this run's own events: the bootstrap's (the daemon stamps the execution on them).
      // The recording closes the epoch however it ends.
      epochClosed = true;
      const { exitCode, drained } = yield* recordProcess({
        session,
        runId,
        runtimeId,
        processId: bootstrap.processId,
        includeUntagged: false,
        bound: options.bootstrapTimeout ?? DOTFILES_BOOTSTRAP_TIMEOUT,
      });
      if (Result.isFailure(drained) && Cause.isTimeoutError(drained.failure)) {
        yield* session
          .signalProcess(DaemonProcessId(bootstrap.processId), DaemonSignals.TERM)
          .pipe(
            Effect.ignore({ log: "Debug", message: "SIGTERM to the run's process did not land" }),
          );
        yield* runs.markRunFailed({
          id: runId,
          errorMessage: `The dotfiles were applied as ${dotfiles.user}; their bootstrap ran for more than 30 minutes and was stopped.`,
        });
        return;
      }
      if (exitCode === undefined) {
        const conflict =
          Result.isFailure(drained) && drained.failure instanceof TelemetrySinkConflictError
            ? drained.failure
            : undefined;
        yield* runs.markRunFailed({
          id: runId,
          errorMessage:
            conflict === undefined
              ? `The dotfiles were applied as ${dotfiles.user}; their bootstrap's exit was not observed (the connection to the workspace closed).`
              : `The dotfiles were applied as ${dotfiles.user}; ${recordConflictMessage(conflict)}`,
        });
        return;
      }
      yield* runs.markRunCompleted({ id: runId, exitCode });
    }),
  );

/**
 * Pure dispatch on the claim outcome. The queue is at-least-once: a redelivered job must never
 * re-run the harness. `already-running` means a previous delivery died mid-run (worker crash,
 * queue redelivery) or is still executing elsewhere — either way this delivery cannot safely execute,
 * so the honest move is to fail the run with a message rather than run it twice or strand it.
 */
export const runExecClaimAction = (
  claim: RunExecClaim,
): "execute" | "skip-terminal" | "fail-already-running" | "fail-missing" => {
  switch (claim.outcome) {
    case "claimed":
      return "execute";
    case "terminal":
      return "skip-terminal";
    case "already-running":
      return "fail-already-running";
    case "not-found":
      return "fail-missing";
  }
};

type ExecuteRunRequirements =
  | RunRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceAttemptRepo
  | ConnectedAccountRepo
  | ConnectedAccountSyncRepo
  | SealantRuntime
  | TelemetrySink;

/** Every way executing a claimed run can fail. */
export type ExecuteRunError = Effect.Error<ReturnType<typeof executeClaimedRun>>;

/** The dispatch's own failures: claiming, renewing and deleting it, and reading its run. */
type RunExecDispatchError = RunExecDispatchRepoError;

/** Exactly one framing, and a user only on the exec framing: why a job is refused, or none. */
const framingProblem = (options: ProcessRunExecJobOptions): string | undefined => {
  const { command, commands, dotfiles, user } = options;
  if ([command, commands, dotfiles].filter((framing) => framing !== undefined).length !== 1) {
    return `Run-exec job for ${options.runId} must carry exactly one framing.`;
  }
  if (user !== undefined && commands === undefined) {
    return `Run-exec job for ${options.runId}: only the exec framing runs as a user.`;
  }
  return undefined;
};

/**
 * A run already moved to `running` for this worker: resolve its executor, exec and capture, read
 * its changes, mark it terminal. Every exit path moves the run off `running`.
 */
const executeClaimedRun = (options: ProcessRunExecJobOptions) =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const { command, commands, dotfiles, user } = options;
    const { target, attemptId, launchCredentialInjections } = yield* resolveRuntimeTarget(
      options.runId,
      options.targetOptions ?? {},
    ).pipe(
      Effect.onError(() =>
        runs
          .markRunFailed({
            id: options.runId,
            errorMessage: "Run execution failed before the workspace runtime was resolved.",
          })
          .pipe(Effect.ignore({ log: "Warn", message: "Marking the run failed did not land" })),
      ),
    );

    // The run reached another executor than the API checked the user against (a restart in
    // between): the user is checked again here, as the API would, before anything starts.
    if (user !== undefined && attemptId !== options.checkedExecutorRunId) {
      const refusal = yield* recheckProcessUser(
        target,
        user,
        options.processUserChannel ?? liveProcessUserChannel,
      );
      if (refusal !== undefined) {
        yield* runs
          .markRunFailed({ id: options.runId, errorMessage: refusal })
          .pipe(Effect.ignore({ log: "Warn", message: "Marking the run failed did not land" }));
        return;
      }
    }

    if (dotfiles !== undefined) {
      // A home's dotfiles touch no login and no worktree: no credential sync-back, no changes.
      yield* produceDotfilesRun(options.runId, target, dotfiles).pipe(
        Effect.onError(() =>
          runs
            .markRunFailed({
              id: options.runId,
              errorMessage: "Applying the dotfiles failed before completion.",
            })
            .pipe(Effect.ignore({ log: "Warn", message: "Marking the run failed did not land" })),
        ),
      );
      return;
    }

    const produce =
      commands !== undefined
        ? produceExecRun(options.runId, target, commands, user)
        : command !== undefined
          ? produceHarnessRun(options.runId, target, command)
          : Effect.void; // unreachable: the framing guard rejected the neither-set case

    yield* settleClaimedRun(
      {
        runId: options.runId,
        attemptId,
        target,
        launchCredentialInjections,
        credentialCipher: options.credentialCipher,
      },
      produce,
    );
  });

/**
 * A whole command an older API queued (the legacy run-exec queues): claim the run, then execute
 * it. A run with a dispatch never comes this way.
 */
export const processRunExecJobEffect = (
  options: ProcessRunExecJobOptions,
): Effect.Effect<void, ExecuteRunError, ExecuteRunRequirements> =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const problem = framingProblem(options);
    if (problem !== undefined) return yield* Effect.fail(new RunExecJobError({ message: problem }));
    const claim = yield* runs.claimRunForExec({ id: options.runId });
    const action = runExecClaimAction(claim);
    if (action === "skip-terminal") {
      yield* Effect.logInfo(
        `Run-exec job for ${options.runId} redelivered after the run reached ${
          claim.outcome === "not-found" ? "an unknown state" : claim.run.status
        }; nothing to do.`,
      );
      return;
    }
    if (action === "fail-missing") {
      return yield* Effect.fail(
        new RunExecJobError({ message: `Run-exec job for unknown run ${options.runId}.` }),
      );
    }
    if (action === "fail-already-running") {
      yield* runs
        .markRunFailed({
          id: options.runId,
          errorMessage:
            "Run-exec job was redelivered while the run was already marked running: a previous delivery died mid-run or is still executing. Failed rather than executed twice.",
        })
        .pipe(Effect.ignore({ log: "Warn", message: "Marking the run failed did not land" }));
      return;
    }
    yield* executeClaimedRun(options);
  });

/**
 * How long a claim on a dispatch lasts without renewal. The worker renews it every third of this
 * while the run executes, so only a worker that stopped (crashed, or lost the database for this
 * long) lets it lapse, and the reaper then fails the run.
 */
export const RUN_EXEC_LEASE = Duration.minutes(2);

/**
 * `effect`, with this claim's lease renewed every third of `lease` until it ends. A renewal that
 * fails (the database blinked) is logged and tried again at the next beat; one that finds the
 * claim gone (the reaper settled the run after a lapse) stops renewing: the run's outcome was
 * already written as unknown, and it stays failed whatever this execution records next (a run's
 * terminal writes only settle a run that has not settled).
 */
export const withDispatchLease = <A, E, R>(
  claim: { readonly runId: string; readonly claimedBy: string },
  lease: Duration.Duration,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | RunExecDispatchRepo> =>
  Effect.gen(function* () {
    const dispatches = yield* RunExecDispatchRepo;
    const leaseDurationMs = Duration.toMillis(lease);
    const renew = Effect.gen(function* () {
      const now = new Date(yield* Clock.currentTimeMillis);
      return yield* dispatches.renewLease({ ...claim, now, leaseDurationMs });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(`Run ${claim.runId}: its lease was not renewed this beat.`, error).pipe(
          Effect.as(true),
        ),
      ),
    );
    const heartbeat = renew.pipe(
      Effect.delay(Duration.millis(Math.max(1, Math.floor(leaseDurationMs / 3)))),
      Effect.repeat({ while: (held) => held }),
      Effect.andThen(
        Effect.logWarning(
          `Run ${claim.runId}: its claim is no longer this worker's; the lease is not renewed.`,
        ),
      ),
    );
    // A heartbeat that dies lets the lease lapse under a live run: said, not silent.
    const observed = heartbeat.pipe(logFailure(`Run ${claim.runId}: its lease heartbeat stopped.`));
    return yield* Effect.scoped(Effect.andThen(Effect.forkScoped(observed), effect));
  });

export interface ProcessRunExecDispatchOptions extends Pick<
  ProcessRunExecJobOptions,
  "credentialCipher" | "targetOptions" | "processUserChannel"
> {
  readonly runId: string;
  /** This worker (`WORKER_ID`); each claim adds a token of its own. */
  readonly workerId: string;
  /** For tests; defaults to `RUN_EXEC_LEASE`. */
  readonly lease?: Duration.Duration;
}

/**
 * A wake-up for a dispatched run: claim its dispatch, which starts the run and clears the stored
 * command, then execute it under a renewed lease, and delete the dispatch once the run settled. A
 * dispatch another worker took, or whose run settled, is left as it is: a run is started at most
 * once. A worker that dies mid-run leaves the dispatch claimed; its lease lapses and the reaper
 * fails the run.
 */
export const processRunExecDispatchEffect = (
  options: ProcessRunExecDispatchOptions,
): Effect.Effect<
  void,
  ExecuteRunError | RunExecDispatchError,
  ExecuteRunRequirements | RunExecDispatchRepo
> => runDispatchedRun(options, executeClaimedRun);

/**
 * {@link processRunExecDispatchEffect} with the claimed run's execution given: the framings above
 * in production, a stand-in in tests.
 */
export const runDispatchedRun = <E, R>(
  options: ProcessRunExecDispatchOptions,
  execute: (options: ProcessRunExecJobOptions) => Effect.Effect<void, E, R>,
): Effect.Effect<void, E | RunExecDispatchError, R | RunRepo | RunExecDispatchRepo> =>
  Effect.gen(function* () {
    const runs = yield* RunRepo;
    const dispatches = yield* RunExecDispatchRepo;
    const lease = options.lease ?? RUN_EXEC_LEASE;
    const claimedBy = `${options.workerId}:${randomUUID()}`;
    const claim = yield* dispatches.claim({
      runId: options.runId,
      claimedBy,
      kinds: runExecDispatchKinds,
      now: new Date(yield* Clock.currentTimeMillis),
      leaseDurationMs: Duration.toMillis(lease),
    });
    if (claim.outcome === "not-pending") {
      yield* Effect.logInfo(
        `Run ${options.runId}: no unclaimed dispatch this worker reads; nothing to do.`,
      );
      return;
    }
    if (claim.outcome === "run-not-queued") {
      yield* Effect.logInfo(
        `Run ${options.runId} left queued (${claim.run.status}) before a worker took it; its dispatch was dropped.`,
      );
      return;
    }

    const finish = dispatches.finish({ runId: options.runId, claimedBy }).pipe(
      Effect.tap((finished) =>
        finished
          ? Effect.void
          : Effect.logWarning(
              `Run ${options.runId} has not settled; its dispatch is left for the reaper.`,
            ),
      ),
      Effect.catch((error) =>
        Effect.logWarning(`Run ${options.runId}: its dispatch was not deleted.`, error),
      ),
    );
    const parsed = yield* Effect.try(() =>
      parseRunExecDispatchPayload(claim.kind, claim.payload),
    ).pipe(
      Effect.map((message) => ({
        runId: options.runId,
        ...(message.command === undefined ? {} : { command: message.command }),
        ...(message.commands === undefined ? {} : { commands: message.commands }),
        ...(message.dotfiles === undefined ? {} : { dotfiles: message.dotfiles }),
        ...(message.user === undefined ? {} : { user: message.user }),
        ...(message.checkedExecutorRunId === undefined
          ? {}
          : { checkedExecutorRunId: message.checkedExecutorRunId }),
      })),
      Effect.result,
    );
    if (Result.isFailure(parsed) || framingProblem(parsed.success) !== undefined) {
      yield* runs
        .markRunFailed({
          id: options.runId,
          errorMessage: "The run's dispatch could not be read; nothing was started.",
        })
        .pipe(Effect.ignore({ log: "Warn", message: "Marking the run failed did not land" }));
      yield* finish;
      return;
    }
    yield* withDispatchLease(
      { runId: options.runId, claimedBy },
      lease,
      execute({
        ...parsed.success,
        ...(options.credentialCipher === undefined
          ? {}
          : { credentialCipher: options.credentialCipher }),
        ...(options.targetOptions === undefined ? {} : { targetOptions: options.targetOptions }),
        ...(options.processUserChannel === undefined
          ? {}
          : { processUserChannel: options.processUserChannel }),
      }),
    ).pipe(Effect.ensuring(finish));
  });
