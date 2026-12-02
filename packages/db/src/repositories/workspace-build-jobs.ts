import {
  parsePersistedWorkspacePublication,
  workspacePublicationSchema,
  nativeImageScopeSchema,
  type WorkspacePublication,
  type NativePublicationKey,
  type NewWorkspace,
} from "@sealant/validators";
import { and, asc, desc, eq, gte, inArray, lt, lte, or, sql } from "drizzle-orm";
import { Context, Effect, Layer, Schema } from "effect";

import { SealantDB } from "../client.js";
import {
  workspaceBuildJobs,
  type NewWorkspaceBuildJob,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobProgress,
  type WorkspaceBuildJobStatus,
} from "../schema.js";

/** One succeeded publish, as the image retention sweep sees it. */
export interface PublishedWorkspaceImage {
  readonly jobId: string;
  readonly runId: string | null;
  readonly registryId: string;
  readonly publication: Exclude<WorkspacePublication, { kind: "boat-native" }>;
  readonly publishedAt: Date;
}

export interface EnqueueWorkspaceBuildJobInput {
  readonly id: string;
  readonly runId?: string;
  readonly registryId: string;
  readonly repository: string;
  readonly tag: string;
  readonly requestPayload: NewWorkspace;
  readonly imageScope?: NativePublicationKey["scope"];
  /** Sealed (encrypted) `secretEnv` JSON; cleared by `clearSecretEnv` after launch. */
  readonly secretEnvSealed?: string;
  readonly idempotencyKey?: string;
  readonly availableAt?: Date;
  readonly maxAttempts?: number;
}

export interface ClaimNextWorkspaceBuildJobInput {
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface MarkWorkspaceBuildJobRunningInput {
  readonly id: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface ClaimWorkspaceBuildJobByIdInput {
  readonly id: string;
  readonly workerId: string;
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

/**
 * The claim a worker holds on a job: who claimed it and which claim (each claim increments
 * `attemptCount`). A lease can expire under a slow build and another worker claim the job; the
 * claim is what tells the two apart.
 */
export interface WorkspaceBuildJobClaim {
  readonly workerId: string;
  readonly attemptCount: number;
}

export interface MarkWorkspaceBuildJobSucceededInput {
  readonly id: string;
  /**
   * The claim this success is made under. The write lands only while the job is still `running`
   * under exactly this claim, so a claimant whose lease expired and was taken over can never also
   * commit success and go on to launch the same run a second time (review 5 #1): its call answers
   * `null`.
   */
  readonly claim: WorkspaceBuildJobClaim;
  readonly builderId: string;
  readonly resultPayload?: NonNullable<WorkspaceBuildJob["resultPayload"]>;
  readonly publication?: WorkspacePublication;
  readonly publishedReference?: string;
  readonly publishedDigestReference?: string;
  readonly publishedDigest?: string;
  readonly finishedAt?: Date;
}

export interface RecordWorkspaceBuildJobProgressInput {
  readonly id: string;
  /** Fenced like success: written only while the job is `running` under exactly this claim. */
  readonly claim: WorkspaceBuildJobClaim;
  /** The build's progress; absent renews the lease alone (the build is alive, and quiet). */
  readonly progress?: WorkspaceBuildJobProgress;
  /**
   * The claim's lease is renewed by this much from now: a build that keeps moving keeps its
   * claim, however long it takes, and only a build that stops moving lets it lapse.
   */
  readonly leaseDurationMs: number;
  readonly now?: Date;
}

export interface MarkWorkspaceBuildJobFailedInput {
  readonly id: string;
  /**
   * The claim this failure is reported under, when a worker's build failed. Fenced like success:
   * the write lands only while the job is still `running` under exactly this claim, so a claimant
   * whose lease expired and was taken over never marks its successor's job failed (review 6 #8);
   * its call answers `null`. Absent (the API failing a job it never claimed): unfenced.
   */
  readonly claim?: WorkspaceBuildJobClaim;
  readonly errorMessage: string;
  readonly errorCode?: string;
  readonly finishedAt?: Date;
}

const parseJob = (job: WorkspaceBuildJob) =>
  Effect.try(() => ({
    ...job,
    imageScope: job.imageScope == null ? null : nativeImageScopeSchema.parse(job.imageScope),
    publication: parsePersistedWorkspacePublication({
      ...job,
      evidence: job.resultPayload?.metadata ?? {},
    }),
  }));

const requiredDate = (value: Date | undefined): Date => {
  return value ?? new Date();
};

/** @deprecated Use WorkspaceBuildJobRepo + WorkspaceBuildJobRepoLive instead. */
export const createWorkspaceBuildJobRepository = (): never => {
  throw new Error("createWorkspaceBuildJobRepository is disabled during the Effect transition.");
};

/** @deprecated Use WorkspaceBuildJobRepoService instead. */
export type WorkspaceBuildJobRepository = WorkspaceBuildJobRepoService;

const workspaceBuildJobRepoOperationSchema = Schema.Literals([
  "claimJobById",
  "claimNextQueuedJob",
  "clearSecretEnv",
  "getJobById",
  "getJobByIdempotencyKey",
  "getLatestJobByRunId",
  "getLatestSucceededJobByPlanHash",
  "insertQueuedJob",
  "listJobsByStatus",
  "listRecoverableJobs",
  "listLatestJobsByRunIds",
  "listPublishedImages",
  "markJobFailed",
  "markJobRunning",
  "markJobSucceeded",
  "recordJobProgress",
  "cancelUnbuiltJob",
  "failExhaustedJobs",
]);

export class WorkspaceBuildJobRepoInvariantError extends Schema.TaggedError<WorkspaceBuildJobRepoInvariantError>()(
  "WorkspaceBuildJobRepoInvariantError",
  {
    operation: workspaceBuildJobRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class WorkspaceBuildJobRepoUnexpectedError extends Schema.TaggedError<WorkspaceBuildJobRepoUnexpectedError>()(
  "WorkspaceBuildJobRepoUnexpectedError",
  {
    operation: workspaceBuildJobRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const workspaceBuildJobRepoErrorSchema = Schema.Union([
  WorkspaceBuildJobRepoInvariantError,
  WorkspaceBuildJobRepoUnexpectedError,
]);

export type WorkspaceBuildJobRepoError = typeof workspaceBuildJobRepoErrorSchema.Type;

type WorkspaceBuildJobRepoOperation = typeof workspaceBuildJobRepoOperationSchema.Type;

const mapWorkspaceBuildJobRepoError = (
  operation: WorkspaceBuildJobRepoOperation,
  cause: unknown,
): WorkspaceBuildJobRepoError => {
  if (
    cause instanceof WorkspaceBuildJobRepoInvariantError ||
    cause instanceof WorkspaceBuildJobRepoUnexpectedError
  ) {
    return cause;
  }

  return new WorkspaceBuildJobRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withWorkspaceBuildJobRepoError = <A>(
  operation: WorkspaceBuildJobRepoOperation,
  effect: Effect.Effect<A, unknown>,
): Effect.Effect<A, WorkspaceBuildJobRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapWorkspaceBuildJobRepoError(operation, cause)));
};

export interface WorkspaceBuildJobRepoService {
  readonly insertQueuedJob: (
    input: EnqueueWorkspaceBuildJobInput,
  ) => Effect.Effect<WorkspaceBuildJob, WorkspaceBuildJobRepoError>;
  readonly getJobById: (
    id: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;
  readonly getJobByIdempotencyKey: (
    idempotencyKey: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;
  readonly getLatestJobByRunId: (
    runId: string,
  ) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;
  /**
   * Latest succeeded job (in the given registry) whose recorded compile-result
   * `metadata.planHash` matches. Keyed by hash, NOT repository:tag — the SDK names every create
   * with a fresh random tag, so the hash is the only stable identity an unchanged plan has.
   */
  readonly getLatestSucceededJobByPlanHash: (input: {
    readonly registryId: string;
    readonly planHash: string;
    readonly imageScope?: NativePublicationKey["scope"];
  }) => Effect.Effect<WorkspaceBuildJob | undefined, WorkspaceBuildJobRepoError>;
  readonly listLatestJobsByRunIds: (
    runIds: readonly string[],
  ) => Effect.Effect<ReadonlyMap<string, WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;
  readonly listJobsByStatus: (
    status: WorkspaceBuildJobStatus,
    limit?: number,
  ) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;
  /**
   * Jobs a claim may take again: a claim whose lease lapsed, or a queued job available by `now`
   * (and, with `queuedBefore`, made available before it), with attempts left.
   */
  readonly listRecoverableJobs: (input: {
    readonly now: Date;
    readonly limit: number;
    readonly queuedBefore?: Date;
  }) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;
  readonly claimNextQueuedJob: (
    input: ClaimNextWorkspaceBuildJobInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  readonly claimJobById: (
    input: ClaimWorkspaceBuildJobByIdInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  readonly markJobRunning: (
    input: MarkWorkspaceBuildJobRunningInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  readonly markJobSucceeded: (
    input: MarkWorkspaceBuildJobSucceededInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  readonly markJobFailed: (
    input: MarkWorkspaceBuildJobFailedInput,
  ) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  /**
   * Record the build's progress and renew the claim's lease. Answers false when the claim no
   * longer holds the job (it was taken over, or the job settled): nothing was written.
   */
  readonly recordJobProgress: (
    input: RecordWorkspaceBuildJobProgressInput,
  ) => Effect.Effect<boolean, WorkspaceBuildJobRepoError>;
  /**
   * Fail a job whose image is not built yet (`queued` or `running`), because its workspace was
   * stopped. The worker building it finds out at its next progress write (it no longer holds a
   * running job) and stops; a fenced success can no longer land, so nothing launches. Answers the
   * job when it was cancelled, null when it had already settled.
   */
  readonly cancelUnbuiltJob: (input: {
    readonly id: string;
    readonly errorMessage: string;
    readonly errorCode: string;
  }) => Effect.Effect<WorkspaceBuildJob | null, WorkspaceBuildJobRepoError>;
  /**
   * Fail the jobs (at most `limit`) claimed as many times as their `maxAttempts` allows whose
   * last claim also ended without settling them: a job that crashes every worker that builds it
   * is failed instead of claimed again forever. Answers the jobs it failed.
   */
  readonly failExhaustedJobs: (input: {
    readonly now: Date;
    readonly limit: number;
    readonly errorMessage: string;
    readonly errorCode: string;
  }) => Effect.Effect<Array<WorkspaceBuildJob>, WorkspaceBuildJobRepoError>;
  /** Drop the sealed secret env once the launch phase has settled; idempotent. */
  readonly clearSecretEnv: (id: string) => Effect.Effect<void, WorkspaceBuildJobRepoError>;
  /**
   * Every succeeded job that recorded a published digest, newest publish first. The image
   * retention sweep's view of what the store may hold: one row per publish, so a digest republished
   * under several jobs appears once per job.
   */
  readonly listPublishedImages: () => Effect.Effect<
    Array<PublishedWorkspaceImage>,
    WorkspaceBuildJobRepoError
  >;
}

export class WorkspaceBuildJobRepo extends Context.Service<
  WorkspaceBuildJobRepo,
  WorkspaceBuildJobRepoService
>()("@sealant/db/WorkspaceBuildJobRepo") {}

/** A job that may be claimed again: its claims so far are fewer than its `maxAttempts`. */
const attemptsLeft = lt(workspaceBuildJobs.attemptCount, workspaceBuildJobs.maxAttempts);

export const WorkspaceBuildJobRepoLive = Layer.effect(
  WorkspaceBuildJobRepo,
  Effect.gen(function* () {
    const db = yield* SealantDB;

    return {
      insertQueuedJob: (input) =>
        withWorkspaceBuildJobRepoError(
          "insertQueuedJob",
          Effect.gen(function* () {
            const [job] = yield* db
              .insert(workspaceBuildJobs)
              .values({
                id: input.id,
                ...(input.runId === undefined ? {} : { runId: input.runId }),
                status: "queued",
                registryId: input.registryId,
                repository: input.repository,
                tag: input.tag,
                requestPayload: input.requestPayload,
                ...(input.imageScope === undefined
                  ? {}
                  : { imageScope: nativeImageScopeSchema.parse(input.imageScope) }),
                ...(input.secretEnvSealed === undefined
                  ? {}
                  : { secretEnvSealed: input.secretEnvSealed }),
                ...(input.idempotencyKey === undefined
                  ? {}
                  : { idempotencyKey: input.idempotencyKey }),
                ...(input.availableAt === undefined ? {} : { availableAt: input.availableAt }),
                ...(input.maxAttempts === undefined ? {} : { maxAttempts: input.maxAttempts }),
              } satisfies NewWorkspaceBuildJob)
              .returning();

            if (job === undefined) {
              return yield* new WorkspaceBuildJobRepoInvariantError({
                operation: "insertQueuedJob",
                message: "Failed to insert workspace build job.",
              });
            }

            return yield* parseJob(job);
          }),
        ),

      getJobById: (id) =>
        withWorkspaceBuildJobRepoError(
          "getJobById",
          Effect.gen(function* () {
            const [job] = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(eq(workspaceBuildJobs.id, id))
              .limit(1);

            return job === undefined ? undefined : yield* parseJob(job);
          }),
        ),

      getJobByIdempotencyKey: (idempotencyKey) =>
        withWorkspaceBuildJobRepoError(
          "getJobByIdempotencyKey",
          Effect.gen(function* () {
            const [job] = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(eq(workspaceBuildJobs.idempotencyKey, idempotencyKey))
              .limit(1);

            return job === undefined ? undefined : yield* parseJob(job);
          }),
        ),

      getLatestJobByRunId: (runId) =>
        withWorkspaceBuildJobRepoError(
          "getLatestJobByRunId",
          Effect.gen(function* () {
            const [job] = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(eq(workspaceBuildJobs.runId, runId))
              .orderBy(desc(workspaceBuildJobs.createdAt))
              .limit(1);

            return job === undefined ? undefined : yield* parseJob(job);
          }),
        ),

      getLatestSucceededJobByPlanHash: (input) =>
        withWorkspaceBuildJobRepoError(
          "getLatestSucceededJobByPlanHash",
          Effect.gen(function* () {
            const [job] = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(
                and(
                  eq(workspaceBuildJobs.status, "succeeded"),
                  eq(workspaceBuildJobs.registryId, input.registryId),
                  ...(input.imageScope === undefined
                    ? []
                    : [
                        sql`${workspaceBuildJobs.imageScope} = ${JSON.stringify(input.imageScope)}::jsonb`,
                      ]),
                  sql`${workspaceBuildJobs.resultPayload} #>> '{metadata,planHash}' = ${input.planHash}`,
                ),
              )
              .orderBy(desc(workspaceBuildJobs.finishedAt))
              .limit(1);

            return job === undefined ? undefined : yield* parseJob(job);
          }),
        ),

      listLatestJobsByRunIds: (runIds) =>
        withWorkspaceBuildJobRepoError(
          "listLatestJobsByRunIds",
          Effect.gen(function* () {
            if (runIds.length === 0) {
              return new Map();
            }

            const jobs = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(inArray(workspaceBuildJobs.runId, [...runIds]))
              .orderBy(desc(workspaceBuildJobs.createdAt));

            const latestJobsByRunId = new Map<string, WorkspaceBuildJob>();

            for (const job of jobs) {
              if (job.runId === null || latestJobsByRunId.has(job.runId)) {
                continue;
              }

              latestJobsByRunId.set(job.runId, yield* parseJob(job));
            }

            return latestJobsByRunId;
          }),
        ),

      listJobsByStatus: (status, limit = 50) =>
        withWorkspaceBuildJobRepoError(
          "listJobsByStatus",
          db
            .select()
            .from(workspaceBuildJobs)
            .where(eq(workspaceBuildJobs.status, status))
            .orderBy(asc(workspaceBuildJobs.createdAt))
            .limit(limit)
            .pipe(Effect.flatMap((jobs) => Effect.forEach(jobs, parseJob))),
        ),

      listRecoverableJobs: ({ now, limit, queuedBefore }) =>
        withWorkspaceBuildJobRepoError(
          "listRecoverableJobs",
          db
            .select()
            .from(workspaceBuildJobs)
            .where(
              and(
                or(
                  and(
                    eq(workspaceBuildJobs.status, "queued"),
                    lte(
                      workspaceBuildJobs.availableAt,
                      queuedBefore !== undefined && queuedBefore < now ? queuedBefore : now,
                    ),
                  ),
                  and(
                    eq(workspaceBuildJobs.status, "running"),
                    lte(workspaceBuildJobs.leaseExpiresAt, now),
                  ),
                ),
                attemptsLeft,
              ),
            )
            .orderBy(asc(workspaceBuildJobs.createdAt), asc(workspaceBuildJobs.id))
            .limit(limit)
            .pipe(Effect.flatMap((jobs) => Effect.forEach(jobs, parseJob))),
        ),

      listPublishedImages: () =>
        withWorkspaceBuildJobRepoError(
          "listPublishedImages",
          Effect.gen(function* () {
            const rows = yield* db
              .select()
              .from(workspaceBuildJobs)
              .where(eq(workspaceBuildJobs.status, "succeeded"))
              .orderBy(desc(workspaceBuildJobs.finishedAt), desc(workspaceBuildJobs.createdAt));
            const result: PublishedWorkspaceImage[] = [];
            for (const row of rows) {
              const job = yield* parseJob(row);
              if (job.publication === null || job.publication.kind === "boat-native") continue;
              result.push({
                jobId: job.id,
                runId: job.runId,
                registryId: job.registryId,
                publication: job.publication,
                publishedAt: job.finishedAt ?? job.updatedAt,
              });
            }
            return result;
          }),
        ),

      claimNextQueuedJob: (input) =>
        withWorkspaceBuildJobRepoError(
          "claimNextQueuedJob",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const now = requiredDate(input.now);
              const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);
              const claimable = and(
                or(
                  and(
                    eq(workspaceBuildJobs.status, "queued"),
                    lte(workspaceBuildJobs.availableAt, now),
                  ),
                  and(
                    eq(workspaceBuildJobs.status, "running"),
                    lte(workspaceBuildJobs.leaseExpiresAt, now),
                  ),
                ),
                attemptsLeft,
              );

              // SKIP LOCKED + the claimable guard repeated in the UPDATE: two workers claiming
              // concurrently must not both win the same job (under read committed the plain
              // SELECT-then-UPDATE both saw the row as claimable), and a worker must not block
              // on — or return empty because of — a row a sibling is mid-claim on.
              const [candidate] = yield* tx
                .select()
                .from(workspaceBuildJobs)
                .where(claimable)
                .orderBy(asc(workspaceBuildJobs.availableAt), asc(workspaceBuildJobs.createdAt))
                .limit(1)
                .for("update", { skipLocked: true });

              if (candidate === undefined) {
                return null;
              }

              const [claimed] = yield* tx
                .update(workspaceBuildJobs)
                .set({
                  status: "running",
                  workerId: input.workerId,
                  claimedAt: now,
                  leaseExpiresAt,
                  startedAt: sql`coalesce(${workspaceBuildJobs.startedAt}, ${now})`,
                  attemptCount: sql`${workspaceBuildJobs.attemptCount} + 1`,
                  progress: null,
                })
                .where(and(eq(workspaceBuildJobs.id, candidate.id), claimable))
                .returning();

              return claimed === undefined ? null : yield* parseJob(claimed);
            }),
          ),
        ),

      claimJobById: (input) =>
        withWorkspaceBuildJobRepoError(
          "claimJobById",
          Effect.gen(function* () {
            const now = requiredDate(input.now);
            const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);

            // One guarded UPDATE: the claimable predicate lives in the WHERE so a concurrent
            // claimer's committed win makes this a no-op instead of a double claim.
            const [claimed] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "running",
                workerId: input.workerId,
                claimedAt: now,
                leaseExpiresAt,
                startedAt: sql`coalesce(${workspaceBuildJobs.startedAt}, ${now})`,
                attemptCount: sql`${workspaceBuildJobs.attemptCount} + 1`,
                progress: null,
              })
              .where(
                and(
                  eq(workspaceBuildJobs.id, input.id),
                  or(
                    eq(workspaceBuildJobs.status, "queued"),
                    and(
                      eq(workspaceBuildJobs.status, "running"),
                      lte(workspaceBuildJobs.leaseExpiresAt, now),
                    ),
                  ),
                  attemptsLeft,
                ),
              )
              .returning();

            return claimed === undefined ? null : yield* parseJob(claimed);
          }),
        ),

      markJobRunning: (input) =>
        withWorkspaceBuildJobRepoError(
          "markJobRunning",
          Effect.gen(function* () {
            const now = requiredDate(input.now);
            const leaseExpiresAt = new Date(now.getTime() + input.leaseDurationMs);

            const [job] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "running",
                workerId: input.workerId,
                claimedAt: now,
                startedAt: now,
                leaseExpiresAt,
              })
              .where(eq(workspaceBuildJobs.id, input.id))
              .returning();

            return job === undefined ? null : yield* parseJob(job);
          }),
        ),

      markJobSucceeded: (input) =>
        withWorkspaceBuildJobRepoError(
          "markJobSucceeded",
          Effect.gen(function* () {
            const [job] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "succeeded",
                builderId: input.builderId,
                ...(input.resultPayload === undefined
                  ? {}
                  : { resultPayload: input.resultPayload }),
                ...(input.publication === undefined
                  ? {}
                  : {
                      publication: workspacePublicationSchema.parse(input.publication),
                      publicationId: input.publication.publicationId,
                    }),
                publishedReference:
                  input.publication?.kind === "oci"
                    ? input.publication.image.reference
                    : input.publication === undefined
                      ? (input.publishedReference ?? null)
                      : null,
                publishedDigestReference:
                  input.publication?.kind === "oci"
                    ? input.publication.image.digestReference
                    : input.publication === undefined
                      ? (input.publishedDigestReference ?? null)
                      : null,
                publishedDigest:
                  input.publication?.kind === "oci"
                    ? input.publication.image.digest
                    : input.publication === undefined
                      ? (input.publishedDigest ?? null)
                      : null,
                finishedAt: input.finishedAt ?? new Date(),
                leaseExpiresAt: null,
                errorCode: null,
                errorMessage: null,
              })
              .where(
                and(
                  eq(workspaceBuildJobs.id, input.id),
                  eq(workspaceBuildJobs.status, "running"),
                  eq(workspaceBuildJobs.workerId, input.claim.workerId),
                  eq(workspaceBuildJobs.attemptCount, input.claim.attemptCount),
                ),
              )
              .returning();

            return job === undefined ? null : yield* parseJob(job);
          }),
        ),

      markJobFailed: (input) =>
        withWorkspaceBuildJobRepoError(
          "markJobFailed",
          Effect.gen(function* () {
            const [job] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "failed",
                ...(input.errorCode === undefined ? {} : { errorCode: input.errorCode }),
                errorMessage: input.errorMessage,
                finishedAt: input.finishedAt ?? new Date(),
                leaseExpiresAt: null,
              })
              .where(
                input.claim === undefined
                  ? eq(workspaceBuildJobs.id, input.id)
                  : and(
                      eq(workspaceBuildJobs.id, input.id),
                      eq(workspaceBuildJobs.status, "running"),
                      eq(workspaceBuildJobs.workerId, input.claim.workerId),
                      eq(workspaceBuildJobs.attemptCount, input.claim.attemptCount),
                    ),
              )
              .returning();

            return job === undefined ? null : yield* parseJob(job);
          }),
        ),

      recordJobProgress: (input) =>
        withWorkspaceBuildJobRepoError(
          "recordJobProgress",
          Effect.gen(function* () {
            const now = requiredDate(input.now);
            const updated = yield* db
              .update(workspaceBuildJobs)
              .set({
                ...(input.progress === undefined ? {} : { progress: input.progress }),
                leaseExpiresAt: new Date(now.getTime() + input.leaseDurationMs),
              })
              .where(
                and(
                  eq(workspaceBuildJobs.id, input.id),
                  eq(workspaceBuildJobs.status, "running"),
                  eq(workspaceBuildJobs.workerId, input.claim.workerId),
                  eq(workspaceBuildJobs.attemptCount, input.claim.attemptCount),
                ),
              )
              .returning({ id: workspaceBuildJobs.id });
            return updated.length > 0;
          }),
        ),

      cancelUnbuiltJob: (input) =>
        withWorkspaceBuildJobRepoError(
          "cancelUnbuiltJob",
          Effect.gen(function* () {
            const [job] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "failed",
                errorCode: input.errorCode,
                errorMessage: input.errorMessage,
                finishedAt: new Date(),
                leaseExpiresAt: null,
              })
              .where(
                and(
                  eq(workspaceBuildJobs.id, input.id),
                  inArray(workspaceBuildJobs.status, ["queued", "running"]),
                ),
              )
              .returning();
            return job === undefined ? null : yield* parseJob(job);
          }),
        ),

      failExhaustedJobs: (input) =>
        withWorkspaceBuildJobRepoError(
          "failExhaustedJobs",
          Effect.gen(function* () {
            const now = requiredDate(input.now);
            // Claimed as many times as it may be and not running under a live claim: every claim
            // ended without settling it (each worker crashed or was killed mid-build).
            const exhausted = and(
              or(
                eq(workspaceBuildJobs.status, "queued"),
                and(
                  eq(workspaceBuildJobs.status, "running"),
                  lte(workspaceBuildJobs.leaseExpiresAt, now),
                ),
              ),
              gte(workspaceBuildJobs.attemptCount, workspaceBuildJobs.maxAttempts),
            );
            const candidates = yield* db
              .select({ id: workspaceBuildJobs.id })
              .from(workspaceBuildJobs)
              .where(exhausted)
              .orderBy(asc(workspaceBuildJobs.createdAt))
              .limit(input.limit);
            if (candidates.length === 0) return [];
            const failed = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "failed",
                errorCode: input.errorCode,
                errorMessage: input.errorMessage,
                finishedAt: now,
                leaseExpiresAt: null,
              })
              .where(
                and(
                  inArray(
                    workspaceBuildJobs.id,
                    candidates.map((candidate) => candidate.id),
                  ),
                  exhausted,
                ),
              )
              .returning();
            return yield* Effect.forEach(failed, parseJob);
          }),
        ),

      clearSecretEnv: (id) =>
        withWorkspaceBuildJobRepoError(
          "clearSecretEnv",
          Effect.gen(function* () {
            yield* db
              .update(workspaceBuildJobs)
              .set({ secretEnvSealed: null })
              .where(eq(workspaceBuildJobs.id, id));
          }),
        ),
    } satisfies WorkspaceBuildJobRepoService;
  }),
);
