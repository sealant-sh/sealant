/**
 * What the runtime instance repositories share: the instance's inputs and errors, its error
 * codes, and the conditions that say a launch's worker is gone.
 */
import {
  workspacePublicationSchema,
  nativeImageScopeSchema,
  type WorkspacePublication,
  type NativePublicationKey,
  type RuntimeAdapterId,
} from "@sealant/validators";
import { and, eq, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import {
  workspaceRuntimeInstances,
  type WorkspaceLaunchCredentialInjection,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceStatus,
  type WorkspaceRuntimeInstanceStopReason,
} from "../../schema.js";

export interface UpsertWorkspaceRuntimeInstanceInput {
  readonly runId: string;
  readonly status: WorkspaceRuntimeInstanceStatus;
  readonly publication?: WorkspacePublication;
  readonly imageScope?: NativePublicationKey["scope"];
  readonly adapter?: RuntimeAdapterId;
  readonly resourceId?: string;
  readonly reference?: string;
  readonly endpoint?: string;
  /** The control scope the executor mounted at `/run/sealant` (see the column). */
  readonly controlScope?: string;
  /** The launching span's W3C context (`launch_traceparent`, `launch_tracestate`). */
  readonly launchTrace?: { readonly traceparent: string; readonly tracestate?: string | undefined };
  readonly errorCode?: string;
  readonly errorMessage?: string;
  /** Launch-time record of how each connected-account credential was injected (env vs file). */
  readonly launchCredentialInjections?: readonly WorkspaceLaunchCredentialInjection[];
  readonly launchedAt?: Date;
  readonly finishedAt?: Date;
  /** The runtime's own lifetime deadline (MicroVM max duration); omit where it has none. */
  readonly runtimeDeadlineAt?: Date;
  /** The blueprint's `sources.workspace.kind` (`capture`, `git`, …); see the column. */
  readonly sourceKind?: string;
  /**
   * Take launch ownership for this worker (`launch_owner`) for `launchLeaseMs` of database time
   * from now. Written with the launch's first `pending` row.
   */
  readonly launchOwner?: string;
  readonly launchLeaseMs?: number;
  /**
   * Write only while `fenceLaunchOwner` still owns the launch: the row is `pending` and names it.
   * A launch the stranded-launch sweep adopted (its ownership lapsed) is no longer the worker's
   * to write, and the upsert fails with `WorkspaceRuntimeInstanceRepoInvariantError`
   * (`LAUNCH_OWNERSHIP_LOST_MESSAGE`). The ownership lease is renewed by the same write.
   */
  readonly fenceLaunchOwner?: string;
  /** The terminal launch write: launch ownership ends (`launch_owner` and its lease cleared). */
  readonly releaseLaunch?: boolean;
  /** The sealantd image the executor's daemon came from; see the column. */
  readonly daemonImage?: string;
  /** Whether that daemon has sealantd's recovery boot; `null` = unknown. See the column. */
  readonly daemonRecoveryBoot?: boolean | null;
}

/** The message of the invariant error a fenced upsert fails with once its launch was adopted. */
export const LAUNCH_OWNERSHIP_LOST_MESSAGE =
  "The launch is no longer this worker's: its ownership lapsed and the stranded-launch sweep adopted the executor.";

/**
 * How long a `pending` row that names an executor but no launch owner (written before launch
 * ownership existed) must stand still before the stranded-launch sweep adopts it.
 */
export const DEFAULT_UNOWNED_LAUNCH_GRACE_MS = 15 * 60_000;

export const workspaceRuntimeInstanceRepoOperationSchema = Schema.Literals([
  "getRuntimeInstanceByRunId",
  "listRuntimeInstancesByRunIds",
  "listRunningInstances",
  "listRetainedLaunches",
  "listStrandedLaunches",
  "adoptStrandedLaunch",
  "listUnidentifiedStrandedLaunches",
  "identifyStrandedLaunch",
  "failLostLaunch",
  "renewLaunchLease",
  "preemptLaunch",
  "listPreservationCandidates",
  "listUnsettledCaptureExecutors",
  "listStoppedWithRemains",
  "markExited",
  "markStopRequested",
  "markStopped",
  "markRemoved",
  "upsertRuntimeInstance",
  "recordHostVmDisk",
  "listHostVmBaseImages",
  "markCaptureClaimed",
]);

export class WorkspaceRuntimeInstanceRepoInvariantError extends Schema.TaggedError<WorkspaceRuntimeInstanceRepoInvariantError>()(
  "WorkspaceRuntimeInstanceRepoInvariantError",
  {
    operation: workspaceRuntimeInstanceRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class WorkspaceRuntimeInstanceRepoUnexpectedError extends Schema.TaggedError<WorkspaceRuntimeInstanceRepoUnexpectedError>()(
  "WorkspaceRuntimeInstanceRepoUnexpectedError",
  {
    operation: workspaceRuntimeInstanceRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const workspaceRuntimeInstanceRepoErrorSchema = Schema.Union([
  WorkspaceRuntimeInstanceRepoInvariantError,
  WorkspaceRuntimeInstanceRepoUnexpectedError,
]);

export type WorkspaceRuntimeInstanceRepoError = typeof workspaceRuntimeInstanceRepoErrorSchema.Type;

export type WorkspaceRuntimeInstanceRepoOperation =
  typeof workspaceRuntimeInstanceRepoOperationSchema.Type;

export const mapWorkspaceRuntimeInstanceRepoError = (
  operation: WorkspaceRuntimeInstanceRepoOperation,
  cause: unknown,
): WorkspaceRuntimeInstanceRepoError => {
  if (
    cause instanceof WorkspaceRuntimeInstanceRepoInvariantError ||
    cause instanceof WorkspaceRuntimeInstanceRepoUnexpectedError
  ) {
    return cause;
  }

  return new WorkspaceRuntimeInstanceRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

/** A stored runtime instance whose publication does not match the row it is in. */
class RuntimeInstanceRecordError extends Schema.TaggedError<RuntimeInstanceRecordError>()(
  "RuntimeInstanceRecordError",
  { message: Schema.String },
) {}

/** A stored row with its publication and image scope decoded; a row that does not decode fails. */
export const parseInstance = (row: WorkspaceRuntimeInstance) =>
  Effect.gen(function* () {
    const publication =
      row.publication == null
        ? null
        : yield* Schema.decodeUnknownEffect(workspacePublicationSchema)(row.publication);
    if ((publication?.publicationId ?? null) !== row.publicationId) {
      return yield* new RuntimeInstanceRecordError({
        message: "Publication identity mismatch.",
      });
    }
    return {
      ...row,
      publication,
      imageScope:
        row.imageScope == null
          ? null
          : yield* Schema.decodeUnknownEffect(nativeImageScopeSchema)(row.imageScope),
    };
  });

export const withWorkspaceRuntimeInstanceRepoError = <A, E>(
  operation: WorkspaceRuntimeInstanceRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceRuntimeInstanceRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => mapWorkspaceRuntimeInstanceRepoError(operation, cause)),
  );
};

export interface MarkWorkspaceRuntimeInstanceStoppedInput {
  readonly runId: string;
  readonly stopReason: WorkspaceRuntimeInstanceStopReason;
  readonly finishedAt?: Date;
}

/**
 * `errorCode` of a launch whose worker was lost before any executor of it can be found: nothing
 * started (or nothing the runtime knows of), so nothing is kept. See `failLostLaunch`.
 */
export const LAUNCH_LOST_ERROR_CODE = "launch-lost";

/** `errorCode` written by `markExited`: the runtime ended without a stop request. */
export const RUNTIME_EXITED_ERROR_CODE = "runtime-exited";

/**
 * `errorCode` of a launch that failed AFTER its capture-sourced runtime became ready (a writer
 * could already have run): the runtime was kept, not removed, and its row carries the identity
 * (`adapter`, `resourceId`, `reference`, `endpoint`) the retained-launch sweep drains it through
 * before it is stopped. `markStopped` settles it like any other stop.
 */
export const LAUNCH_RETAINED_ERROR_CODE = "launch-retained";

export interface MarkWorkspaceRuntimeInstanceExitedInput {
  readonly runId: string;
  /**
   * The resource the exit was observed on. The write is fenced on it: a launch that replaced the
   * resource under the same run (a dead container cleared and re-run) must not be failed by an
   * observation of its predecessor.
   */
  readonly resourceId: string;
  readonly errorMessage: string;
  readonly finishedAt?: Date;
}

/** A `host-vm` executor's disks, as recorded on its run's runtime row. */
export interface HostVmDiskRecord {
  readonly runId: string;
  readonly dataDiskPath: string;
  readonly baseImageDigest: string;
  /** What its runner's firewall lets out, recorded with a normal launch (see the column). */
  readonly runnerEgress?: {
    readonly mode: "standard" | "restricted";
    readonly allowTcpPorts: readonly number[];
  };
}

/** A row naming a `host-vm` base image (`listHostVmBaseImages`). */
export interface HostVmBaseImageReference extends HostVmDiskRecord {
  /** The runtime confirmed the executor removed (`removed_at` set). */
  readonly removed: boolean;
}

/**
 * A launch whose executor started and whose launching worker is gone (see
 * `listStrandedLaunches`): `pending`, naming an executor, and its ownership lapsed — or, written
 * before ownership existed, naming no owner and unchanged for `unownedGraceMs`.
 */
/** A `pending` launch whose worker is gone: ownership lapsed, or ownerless and stale. */
export const launchOwnershipLapsed = (unownedGraceMs: number, lapsedForMs = 0) =>
  or(
    and(
      isNotNull(workspaceRuntimeInstances.launchOwner),
      or(
        isNull(workspaceRuntimeInstances.launchLeaseExpiresAt),
        lte(
          workspaceRuntimeInstances.launchLeaseExpiresAt,
          sql`now() - (${Math.max(0, Math.round(lapsedForMs))} * interval '1 millisecond')`,
        ),
      ),
    ),
    and(
      isNull(workspaceRuntimeInstances.launchOwner),
      lte(
        workspaceRuntimeInstances.updatedAt,
        sql`now() - (${Math.max(0, Math.round(unownedGraceMs + lapsedForMs))} * interval '1 millisecond')`,
      ),
    ),
  );

/** A stranded launch that never recorded its executor (see `listUnidentifiedStrandedLaunches`). */
export const strandedUnidentified = (unownedGraceMs: number, lapsedForMs = 0) =>
  and(
    eq(workspaceRuntimeInstances.status, "pending"),
    isNull(workspaceRuntimeInstances.resourceId),
    launchOwnershipLapsed(unownedGraceMs, lapsedForMs),
  );

export const stranded = (unownedGraceMs: number) =>
  and(
    eq(workspaceRuntimeInstances.status, "pending"),
    isNotNull(workspaceRuntimeInstances.resourceId),
    or(
      and(
        isNotNull(workspaceRuntimeInstances.launchOwner),
        or(
          isNull(workspaceRuntimeInstances.launchLeaseExpiresAt),
          lte(workspaceRuntimeInstances.launchLeaseExpiresAt, sql`now()`),
        ),
      ),
      and(
        isNull(workspaceRuntimeInstances.launchOwner),
        lte(
          workspaceRuntimeInstances.updatedAt,
          sql`now() - (${Math.max(0, Math.round(unownedGraceMs))} * interval '1 millisecond')`,
        ),
      ),
    ),
  );
