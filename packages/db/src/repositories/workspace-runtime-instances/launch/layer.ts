import { and, desc, eq, isNotNull, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { workspaceRuntimeInstances } from "../../../schema.js";
import {
  parseInstance,
  withWorkspaceRuntimeInstanceRepoError,
  LAUNCH_LOST_ERROR_CODE,
  LAUNCH_RETAINED_ERROR_CODE,
  strandedUnidentified,
  stranded,
} from "../shared.js";
import { WorkspaceRuntimeLaunchRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceRuntimeLaunchRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceRuntimeLaunchRepo.of({
      listRetainedLaunches: () =>
        withWorkspaceRuntimeInstanceRepoError(
          "listRetainedLaunches",
          db
            .select()
            .from(workspaceRuntimeInstances)
            .where(
              and(
                eq(workspaceRuntimeInstances.status, "failed"),
                eq(workspaceRuntimeInstances.errorCode, LAUNCH_RETAINED_ERROR_CODE),
              ),
            )
            .orderBy(desc(workspaceRuntimeInstances.updatedAt))
            .pipe(Effect.flatMap((rows) => Effect.forEach(rows, parseInstance))),
        ),

      listStrandedLaunches: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "listStrandedLaunches",
          db
            .select()
            .from(workspaceRuntimeInstances)
            .where(stranded(input.unownedGraceMs))
            .orderBy(desc(workspaceRuntimeInstances.updatedAt))
            .pipe(Effect.flatMap((rows) => Effect.forEach(rows, parseInstance))),
        ),

      adoptStrandedLaunch: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "adoptStrandedLaunch",
          Effect.gen(function* () {
            const [adopted] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                status: "failed",
                errorCode: LAUNCH_RETAINED_ERROR_CODE,
                errorMessage: input.errorMessage,
                launchOwner: null,
                launchLeaseExpiresAt: null,
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  stranded(input.unownedGraceMs),
                ),
              )
              .returning();
            return adopted === undefined ? undefined : yield* parseInstance(adopted);
          }),
        ),

      listUnidentifiedStrandedLaunches: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "listUnidentifiedStrandedLaunches",
          db
            .select()
            .from(workspaceRuntimeInstances)
            .where(strandedUnidentified(input.unownedGraceMs))
            .orderBy(desc(workspaceRuntimeInstances.updatedAt))
            .pipe(Effect.flatMap((rows) => Effect.forEach(rows, parseInstance))),
        ),

      identifyStrandedLaunch: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "identifyStrandedLaunch",
          Effect.gen(function* () {
            const [identified] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                adapter: input.adapter,
                resourceId: input.resourceId,
                reference: input.reference,
                ...(input.endpoint === undefined ? {} : { endpoint: input.endpoint }),
                ...(input.controlScope === undefined ? {} : { controlScope: input.controlScope }),
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  strandedUnidentified(input.unownedGraceMs),
                ),
              )
              .returning();
            return identified === undefined ? undefined : yield* parseInstance(identified);
          }),
        ),

      failLostLaunch: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "failLostLaunch",
          Effect.gen(function* () {
            const [failed] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                status: "failed",
                errorCode: LAUNCH_LOST_ERROR_CODE,
                errorMessage: input.errorMessage,
                launchOwner: null,
                launchLeaseExpiresAt: null,
                finishedAt: new Date(),
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  strandedUnidentified(input.unownedGraceMs, input.lostGraceMs),
                ),
              )
              .returning();
            return failed === undefined ? undefined : yield* parseInstance(failed);
          }),
        ),

      preemptLaunch: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "preemptLaunch",
          Effect.gen(function* () {
            const [preempted] = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                status: "failed",
                errorCode: LAUNCH_RETAINED_ERROR_CODE,
                errorMessage: input.errorMessage,
                launchOwner: null,
                launchLeaseExpiresAt: null,
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  eq(workspaceRuntimeInstances.status, "pending"),
                  isNotNull(workspaceRuntimeInstances.resourceId),
                ),
              )
              .returning();
            return preempted === undefined ? undefined : yield* parseInstance(preempted);
          }),
        ),

      renewLaunchLease: (input) =>
        withWorkspaceRuntimeInstanceRepoError(
          "renewLaunchLease",
          Effect.gen(function* () {
            const renewed = yield* db
              .update(workspaceRuntimeInstances)
              .set({
                launchLeaseExpiresAt: sql`now() + (${Math.max(0, Math.round(input.leaseMs))} * interval '1 millisecond')`,
              })
              .where(
                and(
                  eq(workspaceRuntimeInstances.runId, input.runId),
                  eq(workspaceRuntimeInstances.status, "pending"),
                  eq(workspaceRuntimeInstances.launchOwner, input.owner),
                ),
              )
              .returning({ runId: workspaceRuntimeInstances.runId });
            return renewed.length > 0;
          }),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceRuntimeLaunchRepo, never, SealantDB> = Layer.effect(
  WorkspaceRuntimeLaunchRepo,
  make,
);
