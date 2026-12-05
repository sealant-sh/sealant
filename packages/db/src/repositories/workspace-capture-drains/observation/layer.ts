import { and, eq, inArray, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import {
  drainLabelsOutranking,
  nextUnsavedObservations,
  statusSupersedes,
} from "../../../capture-evidence-order.js";
import { SealantDB } from "../../../client/service.js";
import {
  workspaceCaptureDrains,
  type NewWorkspaceCaptureDrain,
  type WorkspaceCaptureDrainState,
} from "../../../schema.js";
import {
  withRepoError,
  NO_DELETION,
  deletionColumns,
  markCurrentWriter,
  microseconds,
} from "../shared.js";
import { WorkspaceCaptureObservationRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceCaptureObservationRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceCaptureObservationRepo.of({
      recordObservation: (input) =>
        withRepoError(
          "recordObservation",
          Effect.gen(function* () {
            // The executor was removed (or found gone): nothing is retained any more.
            const endsRetention =
              input.state === "stopped" || input.state === "discarded" || input.state === "gone";
            // A terminal label never replaces a stronger one (`drainLabelsOutranking`): a pass
            // that finds the runtime gone after a removal recorded on evidence, or after the
            // owner's discard, does not relabel the run.
            const outranking = endsRetention ? drainLabelsOutranking(input.state) : [];
            const set = {
              state: input.state,
              detail: input.detail,
              observedAt: new Date(),
              ...(endsRetention
                ? { retainedAt: null, nextRecoveryAt: null, captureTokenSealed: null }
                : {}),
            };
            yield* db
              .insert(workspaceCaptureDrains)
              .values({ runId: input.runId, ...set } satisfies NewWorkspaceCaptureDrain)
              .onConflictDoUpdate({
                target: workspaceCaptureDrains.runId,
                set:
                  outranking.length > 0
                    ? {
                        ...set,
                        state: sql<WorkspaceCaptureDrainState>`case when ${inArray(workspaceCaptureDrains.state, outranking)} then ${workspaceCaptureDrains.state} else ${input.state} end`,
                        detail: sql<
                          string | null
                        >`case when ${inArray(workspaceCaptureDrains.state, outranking)} then ${workspaceCaptureDrains.detail} else ${input.detail} end`,
                      }
                    : set,
              });
          }),
        ),

      openObservation: (input) =>
        withRepoError(
          "openObservation",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              yield* tx
                .insert(workspaceCaptureDrains)
                .values({ runId: input.runId } satisfies NewWorkspaceCaptureDrain)
                .onConflictDoNothing();
              const [current] = yield* tx
                .select(deletionColumns)
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current === undefined) {
                return yield* Effect.fail(
                  new Error(`Opening an observation of run ${input.runId} found no row.`),
                );
              }
              if (current.deletionState === "deleted") {
                return { refused: "deleted" as const };
              }
              // An issued removal is refused whatever its hold: the runtime may still carry it
              // out, and nothing asked now could stop it (review 8 #7).
              if (
                current.deletionState === "deleting-issued" ||
                (current.deletionState === "deleting" && current.deletionLive)
              ) {
                return { refused: "deleting" as const };
              }
              const fence = sql`jsonb_build_object(${input.token}::text, jsonb_build_object('openedAt', now(), 'expiresAt', now() + (${Math.max(
                0,
                Math.round(input.ttlMs),
              )} * interval '1 millisecond')))`;
              const [row] = yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  observationFences: sql`${workspaceCaptureDrains.observationFences} || ${fence}`,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                  // A removal whose hold lapsed (its deleter died) is voided by what it admits.
                  ...(current.deletionState === "deleting" ? NO_DELETION : {}),
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .returning({
                  openedAt: sql<string>`${workspaceCaptureDrains.observationFences} -> ${input.token}::text ->> 'openedAt'`,
                });
              if (row === undefined) {
                return yield* Effect.fail(
                  new Error(`Opening an observation of run ${input.runId} wrote no row.`),
                );
              }
              return { openedAt: new Date(row.openedAt) };
            }),
          ),
        ),

      closeObservation: (input) =>
        withRepoError(
          "closeObservation",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  observationFences: sql`${workspaceCaptureDrains.observationFences} - ${input.token}::text`,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .pipe(Effect.asVoid);
            }),
          ),
        ),

      endObservation: (input) =>
        withRepoError(
          "endObservation",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  observationFences: sql`jsonb_set(${workspaceCaptureDrains.observationFences}, ARRAY[${input.token}::text, 'expiresAt'], to_jsonb(least((${workspaceCaptureDrains.observationFences} -> ${input.token}::text ->> 'expiresAt')::timestamptz, now())))`,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                })
                .where(
                  and(
                    eq(workspaceCaptureDrains.runId, input.runId),
                    sql`${workspaceCaptureDrains.observationFences} -> ${input.token}::text IS NOT NULL`,
                  ),
                )
                .pipe(Effect.asVoid);
            }),
          ),
        ),

      recordStatus: (input) =>
        withRepoError(
          "recordStatus",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              yield* tx
                .insert(workspaceCaptureDrains)
                .values({ runId: input.runId } satisfies NewWorkspaceCaptureDrain)
                .onConflictDoNothing();
              const fences = workspaceCaptureDrains.observationFences;
              // When this answer's request was sent (the database's clock), from its fence; a
              // fence already resolved by a later observation leaves it unknown (null).
              const openedAt =
                input.fence === undefined
                  ? sql`now()`
                  : sql`(${fences} -> ${input.fence}::text ->> 'openedAt')::timestamptz`;
              const [current] = yield* tx
                .select({
                  lastStatus: workspaceCaptureDrains.lastStatus,
                  unsavedStatuses: workspaceCaptureDrains.unsavedStatuses,
                  deletionState: workspaceCaptureDrains.deletionState,
                  causallyAfter: sql<boolean>`coalesce(${workspaceCaptureDrains.lastStatusRecordedAt} IS NULL OR ${openedAt} > ${workspaceCaptureDrains.lastStatusRecordedAt}, false)`,
                  // The same instants in microseconds (the database's clock), for the unsaved
                  // answers on record, which each keep when they were recorded.
                  lastRecordedAtUs: sql<
                    string | null
                  >`(extract(epoch FROM ${workspaceCaptureDrains.lastStatusRecordedAt}) * 1000000)::bigint::text`,
                  askedAtUs: sql<
                    string | null
                  >`(extract(epoch FROM ${openedAt}) * 1000000)::bigint::text`,
                  nowUs: sql<string>`(extract(epoch FROM now()) * 1000000)::bigint::text`,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current === undefined) {
                return yield* Effect.fail(
                  new Error(`Recording a status of run ${input.runId} found no row.`),
                );
              }
              const replaces = statusSupersedes({
                stored: current.lastStatus,
                incoming: input.status,
                causallyAfter: current.causallyAfter,
              });
              // Every unsaved answer no later one covers stays on record, whichever status is
              // the latest (review 9 #4, decision 25).
              const unsaved = nextUnsavedObservations({
                unsaved: current.unsavedStatuses,
                stored: current.lastStatus,
                storedRecordedAt: microseconds(current.lastRecordedAtUs),
                incoming: input.status,
                askedAt: microseconds(current.askedAtUs),
                recordedAt: Number(current.nowUs),
              });
              // This fence resolves, and so does every fence that lapsed before it was opened:
              // this answer was asked for after their owners could still be waiting on theirs.
              const remaining =
                input.fence === undefined
                  ? sql`${fences}`
                  : sql`(SELECT coalesce(jsonb_object_agg(f.key, f.value), '{}'::jsonb) FROM jsonb_each(${fences}) AS f(key, value) WHERE f.key <> ${input.fence}::text AND coalesce((f.value ->> 'expiresAt')::timestamptz >= ${openedAt}, true))`;
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  observationFences: remaining,
                  unsavedStatuses: unsaved,
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                  // Received evidence outranks a removal decided before it: voided (decision 21).
                  // One already issued cannot be: it stays until its outcome is known, and the
                  // bumped version keeps it from being issued again on the old evidence.
                  ...(current.deletionState === "deleting" ? NO_DELETION : {}),
                  ...(replaces
                    ? {
                        lastStatus: input.status,
                        lastStatusAt: input.observedAt,
                        lastStatusRecordedAt: sql`now()`,
                      }
                    : {}),
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return replaces;
            }),
          ),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceCaptureObservationRepo, never, SealantDB> = Layer.effect(
  WorkspaceCaptureObservationRepo,
  make,
);
