import type { BoatRun } from "@sealant/validators";
import { and, eq, isNotNull, isNull, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { workspaceRuntimeInstances } from "../../../schema/workspace-build-jobs.js";
import { BoatRunStoreError, stale, absent, boundary, one, makeQueries } from "../shared.js";
import { BoatRunDeletionRepo, type BoatRunDeletionRepoService } from "./service.js";

/** Nothing can start on the VM again: never bound (the claim fences it), or fenced. */
const cannotStart = or(isNull(boatRuns.target), isNotNull(boatRuns.fencedAt));

export const make: Effect.Effect<BoatRunDeletionRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { runtimeOf, required } = makeQueries(db);

    /** A VM is deleted only for a run that is stopping or failed, and that names this VM. */
    const stopping = runtimeOf(
      eq(workspaceRuntimeInstances.resourceId, boatRuns.sandboxId),
      sql`(${workspaceRuntimeInstances.stopReason} is not null or ${workspaceRuntimeInstances.status} = 'failed')`,
    );

    const claimDeletion = Effect.fnUntraced(function* (runId: string, claimMs: number) {
      const claimed = yield* one(
        yield* db
          .update(boatRuns)
          .set({
            // Milliseconds, so the claim reads back exactly and only its holder can give it up.
            deletionClaimedAt: sql`date_trunc('milliseconds', now())`,
            fencedAt: sql`coalesce(${boatRuns.fencedAt}, now())`,
            heldReason: null,
            conflictingSandboxes: [],
          })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNotNull(boatRuns.sandboxId),
              isNull(boatRuns.absentAt),
              isNull(boatRuns.deletionOperationId),
              sql`(${boatRuns.deletionClaimedAt} is null or ${boatRuns.deletionClaimedAt} <= now() - ${claimMs} * interval '1 millisecond')`,
              cannotStart,
              stopping,
            ),
          )
          .returning(),
      );
      if (claimed !== undefined) return claimed;
      const [state] = yield* db
        .select({
          // Another call's live claim, its recorded operation or Boat's absence.
          taken: sql<boolean>`(${boatRuns.absentAt} is not null or ${boatRuns.deletionOperationId} is not null or coalesce(${boatRuns.deletionClaimedAt} > now() - ${claimMs} * interval '1 millisecond', false))`,
          startable: sql<boolean>`(${boatRuns.target} is not null and ${boatRuns.fencedAt} is null)`,
        })
        .from(boatRuns)
        .where(eq(boatRuns.runId, runId));
      if (state === undefined) return yield* Effect.fail(stale());
      // This call sends nothing: the claimant's DELETE, its operation or the absence decides.
      if (state.taken) return undefined;
      return yield* Effect.fail(
        new BoatRunStoreError({ code: state.startable ? "binding-conflict" : "run-stopped" }),
      );
    });

    const lapseDeletionClaim = Effect.fnUntraced(function* (run: BoatRun) {
      if (run.deletionClaimedAt === null) return;
      yield* db
        .update(boatRuns)
        .set({ deletionClaimedAt: new Date(0) })
        .where(
          and(
            eq(boatRuns.runId, run.runId),
            eq(boatRuns.deletionClaimedAt, run.deletionClaimedAt),
            isNull(boatRuns.deletionOperationId),
            isNull(boatRuns.absentAt),
          ),
        );
    });

    const recordDeletion = Effect.fnUntraced(function* (
      runId: string,
      operation: Parameters<BoatRunDeletionRepoService["recordDeletion"]>[1],
    ) {
      const recorded = yield* one(
        yield* db
          .update(boatRuns)
          .set({
            deletionOperationId: operation.id,
            heldReason: null,
            conflictingSandboxes: [],
            // Boat's own completed deletion of this exact VM is its absence: one statement.
            ...(operation.completed
              ? { ...absent("deletion-completed"), deletionCompletedAt: sql`now()` }
              : {}),
          })
          .where(
            and(
              eq(boatRuns.runId, runId),
              eq(boatRuns.sandboxId, operation.sandboxId),
              isNull(boatRuns.absentAt),
              or(
                isNull(boatRuns.deletionOperationId),
                eq(boatRuns.deletionOperationId, operation.id),
              ),
              cannotStart,
              stopping,
            ),
          )
          .returning(),
      );
      if (recorded !== undefined) return recorded;
      const saved = yield* required(runId);
      if (saved.sandboxId !== operation.sandboxId)
        return yield* Effect.fail(new BoatRunStoreError({ code: "target-conflict" }));
      // Another pass already recorded Boat's absence of it.
      if (saved.absentAt !== null) return saved;
      if (saved.deletionOperationId !== null && saved.deletionOperationId !== operation.id)
        return yield* Effect.fail(new BoatRunStoreError({ code: "target-conflict" }));
      return yield* Effect.fail(
        saved.target !== null && saved.fencedAt === null
          ? new BoatRunStoreError({ code: "binding-conflict" })
          : new BoatRunStoreError({ code: "run-stopped" }),
      );
    });
    return BoatRunDeletionRepo.of({
      claimDeletion: (runId, claimMs) => boundary(claimDeletion(runId, claimMs)),
      lapseDeletionClaim: (run) => boundary(lapseDeletionClaim(run)),
      recordDeletion: (runId, operation) => boundary(recordDeletion(runId, operation)),
    });
  },
);

export const layer: Layer.Layer<BoatRunDeletionRepo, never, SealantDB> = Layer.effect(
  BoatRunDeletionRepo,
  make,
);
