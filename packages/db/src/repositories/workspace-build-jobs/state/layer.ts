import { workspacePublicationSchema } from "@sealant/validators";
import { and, asc, eq, gte, inArray, lte, or, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { workspaceBuildJobs } from "../../../schema.js";
import { parseJob, requiredDate, withWorkspaceBuildJobRepoError, attemptsLeft } from "../shared.js";
import { WorkspaceBuildJobStateRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceBuildJobStateRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceBuildJobStateRepo.of({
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
            const publication =
              input.publication === undefined
                ? undefined
                : yield* Schema.decodeUnknownEffect(workspacePublicationSchema)(input.publication);
            const [job] = yield* db
              .update(workspaceBuildJobs)
              .set({
                status: "succeeded",
                builderId: input.builderId,
                ...(input.resultPayload === undefined
                  ? {}
                  : { resultPayload: input.resultPayload }),
                ...(publication === undefined
                  ? {}
                  : { publication, publicationId: publication.publicationId }),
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
    });
  });

export const layer: Layer.Layer<WorkspaceBuildJobStateRepo, never, SealantDB> = Layer.effect(
  WorkspaceBuildJobStateRepo,
  make,
);
