import { nativeImageScopeSchema } from "@sealant/validators";
import { and, asc, desc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import {
  workspaceBuildJobs,
  type NewWorkspaceBuildJob,
  type WorkspaceBuildJob,
} from "../../../schema.js";
import {
  type PublishedWorkspaceImage,
  parseJob,
  WorkspaceBuildJobRepoInvariantError,
  withWorkspaceBuildJobRepoError,
  attemptsLeft,
} from "../shared.js";
import { WorkspaceBuildJobRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceBuildJobRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    return WorkspaceBuildJobRepo.of({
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
                  : {
                      imageScope: Schema.decodeUnknownSync(nativeImageScopeSchema)(
                        input.imageScope,
                      ),
                    }),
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
    });
  },
);

export const layer: Layer.Layer<WorkspaceBuildJobRepo, never, SealantDB> = Layer.effect(
  WorkspaceBuildJobRepo,
  make,
);
