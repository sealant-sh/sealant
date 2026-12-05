import { Context, Effect, Schema } from "effect";

import {
  type Run,
  type RunExecCommandRecord,
  type RunExecDispatchTrace,
  type RunFileChange,
  type RunMode,
  type RunStatus,
} from "../../schema.js";

export interface CreateRunInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly ownerUserId: string;
  readonly harnessId: string;
  readonly mode?: RunMode;
  readonly prompt?: string;
  readonly attemptId?: string;
  /** The resolved server-side invocation, persisted so the run is self-describing. */
  readonly command?: RunExecCommandRecord;
  /** Opaque caller correlation bag, stored verbatim and echoed on reads. */
  readonly metadata?: Record<string, unknown>;
  /** The Linux user the run's processes start as (a login name or a uid); absent: the workspace's. */
  readonly processUser?: string;
  /**
   * The run's execution, for a run the worker executes: written in the same transaction as the run,
   * so the run is never `queued` without it, and neither is written when either fails.
   */
  readonly dispatch?: RunExecDispatchInput;
}

/** What a worker executes for a run (`run_exec_dispatches`), as the run is created. */
export interface RunExecDispatchInput {
  /** The message kind; a worker claims only kinds it can read. */
  readonly kind: string;
  /** The message the worker parses at its claim; cleared once the run starts. */
  readonly payload: object;
  /** The creating request's trace, which the run's execution continues. */
  readonly trace?: RunExecDispatchTrace | undefined;
}

/** A create that carries the caller's idempotency key (see `RunRepoService.createRunOnce`). */
export interface CreateRunOnceInput extends CreateRunInput {
  readonly idempotencyKey: string;
}

/** What `createRunOnce` answered: the run, and whether an earlier create with the key made it. */
export interface CreatedRun {
  readonly run: Run;
  readonly replayed: boolean;
}

export interface MarkRunRunningInput {
  readonly id: string;
  readonly startedAt?: Date;
}

export interface ClaimRunForExecInput {
  readonly id: string;
  readonly startedAt?: Date;
}

/**
 * The queued→running transition as a CLAIM: exactly one caller gets `claimed`, every other
 * delivery of the same run learns what state it actually found. The queue is at-least-once —
 * without this, a redelivered run-exec job re-runs the harness against the workspace.
 */
export type RunExecClaim =
  | { readonly outcome: "claimed"; readonly run: Run }
  | { readonly outcome: "already-running"; readonly run: Run }
  | { readonly outcome: "terminal"; readonly run: Run }
  | { readonly outcome: "not-found" };

/**
 * How a completed run's program ended, as far as anything recorded it: exactly one of an exit
 * code, the signal that ended it, or that nothing recorded how it ended. A run never gets an exit
 * code it did not have.
 */
export type RunExit =
  /** It exited with this code. */
  | { readonly exitCode: number; readonly exitSignal?: never; readonly exitUnrecorded?: never }
  /** A signal ended it (its POSIX number): it has no exit code. */
  | { readonly exitSignal: number; readonly exitCode?: never; readonly exitUnrecorded?: never }
  /** Nothing recorded how it ended, such as a session closed before its exit arrived. */
  | { readonly exitUnrecorded: true; readonly exitCode?: never; readonly exitSignal?: never };

export type MarkRunCompletedInput = RunExit & {
  readonly id: string;
  readonly finishedAt?: Date;
  readonly diff?: string;
  readonly changedFiles?: readonly RunFileChange[];
  /** Reading the run's changes ran and failed: recorded, so it is never read as "no changes". */
  readonly changesReadFailed?: boolean;
};

export interface MarkRunFailedInput {
  readonly id: string;
  readonly exitCode?: number;
  readonly errorMessage?: string;
  readonly finishedAt?: Date;
  readonly diff?: string;
  readonly changedFiles?: readonly RunFileChange[];
  /** Reading the run's changes ran and failed. */
  readonly changesReadFailed?: boolean;
}

export interface ListRunsInput {
  readonly ownerUserId?: string;
  readonly workspaceId?: string;
  readonly statuses?: readonly RunStatus[];
  readonly limit?: number;
}

/** A running interactive run: its id and the workspace whose runtime it runs on. */
export interface RunningInteractiveRun {
  readonly id: string;
  readonly workspaceId: string;
}

export const runRepoOperationSchema = Schema.Literals([
  "createRun",
  "createRunOnce",
  "getRunById",
  "getRunByIdempotencyKey",
  "listRuns",
  "listRunningInteractiveRuns",
  "markRunRunning",
  "claimRunForExec",
  "markRunCompleted",
  "markRunFailed",
]);

export class RunRepoInvariantError extends Schema.TaggedError<RunRepoInvariantError>()(
  "RunRepoInvariantError",
  {
    operation: runRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class RunRepoUnexpectedError extends Schema.TaggedError<RunRepoUnexpectedError>()(
  "RunRepoUnexpectedError",
  {
    operation: runRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const runRepoErrorSchema = Schema.Union([RunRepoInvariantError, RunRepoUnexpectedError]);

export type RunRepoError = typeof runRepoErrorSchema.Type;

export interface RunRepoService {
  readonly createRun: (input: CreateRunInput) => Effect.Effect<Run, RunRepoError>;
  /**
   * Creates the run, or answers the run of the same owner an earlier create with the same key
   * made (`replayed`), when two creates with one key race. Nothing about the existing run changes.
   */
  readonly createRunOnce: (input: CreateRunOnceInput) => Effect.Effect<CreatedRun, RunRepoError>;
  readonly getRunById: (id: string) => Effect.Effect<Run | undefined, RunRepoError>;
  /** The owner's run that a create with this idempotency key made. */
  readonly getRunByIdempotencyKey: (input: {
    readonly ownerUserId: string;
    readonly idempotencyKey: string;
  }) => Effect.Effect<Run | undefined, RunRepoError>;
  readonly listRuns: (input?: ListRunsInput) => Effect.Effect<readonly Run[], RunRepoError>;
  /**
   * Every running interactive run, of every owner, oldest first: the runs whose telemetry is
   * recorded live. Not capped: a live session past the newest hundred running runs is still listed.
   */
  readonly listRunningInteractiveRuns: () => Effect.Effect<
    readonly RunningInteractiveRun[],
    RunRepoError
  >;
  readonly markRunRunning: (input: MarkRunRunningInput) => Effect.Effect<Run | null, RunRepoError>;
  readonly claimRunForExec: (
    input: ClaimRunForExecInput,
  ) => Effect.Effect<RunExecClaim, RunRepoError>;
  /**
   * Completes a run that has not settled (queued or running), and answers `null` for one that
   * has: a run already failed, such as one reaped after its worker's lease lapsed, stays failed.
   */
  readonly markRunCompleted: (
    input: MarkRunCompletedInput,
  ) => Effect.Effect<Run | null, RunRepoError>;
  /**
   * Fails a run that has not settled (queued or running), and answers `null` for one that has: a
   * completion whose answer was lost is never written over as a failure.
   */
  readonly markRunFailed: (input: MarkRunFailedInput) => Effect.Effect<Run | null, RunRepoError>;
}

export class RunRepo extends Context.Service<RunRepo, RunRepoService>()(
  "@sealant/db/repositories/runs/RunRepo",
) {}
