import { and, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { workspaceCreateReservations } from "../../schema.js";
import {
  operationSchema,
  type WorkspaceCreateReservationKey,
  WorkspaceCreateReservationRepo,
  type WorkspaceCreateReservationRepoError,
  type WorkspaceCreateReservationRepoService,
  WorkspaceCreateReservationRepoUnexpectedError,
} from "./service.js";

const withRepoError = <A, E>(
  operation: typeof operationSchema.Type,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, WorkspaceCreateReservationRepoError> =>
  effect.pipe(
    Effect.mapError((cause) =>
      cause instanceof WorkspaceCreateReservationRepoUnexpectedError
        ? cause
        : new WorkspaceCreateReservationRepoUnexpectedError({
            operation,
            message: cause instanceof Error ? cause.message : `${operation} failed.`,
            cause,
          }),
    ),
  );

const keyMatches = (input: WorkspaceCreateReservationKey) =>
  and(
    eq(workspaceCreateReservations.ownerUserId, input.ownerUserId),
    eq(workspaceCreateReservations.idempotencyKey, input.idempotencyKey),
  );

export const make: Effect.Effect<WorkspaceCreateReservationRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;

    const read = (input: WorkspaceCreateReservationKey) =>
      Effect.gen(function* () {
        const [row] = yield* db
          .select()
          .from(workspaceCreateReservations)
          .where(keyMatches(input))
          .limit(1);
        return row;
      });

    const readExisting = (input: WorkspaceCreateReservationKey) =>
      Effect.gen(function* () {
        const row = yield* read(input);
        if (row === undefined) {
          return yield* Effect.fail(
            new Error(`The create reservation of key ${input.idempotencyKey} was not written.`),
          );
        }
        return row;
      });

    return {
      reserve: (input) =>
        withRepoError(
          "reserve",
          Effect.gen(function* () {
            yield* db
              .insert(workspaceCreateReservations)
              .values({
                ownerUserId: input.ownerUserId,
                idempotencyKey: input.idempotencyKey,
                state: "pending",
                ...(input.launchId === undefined ? {} : { launchId: input.launchId }),
              })
              .onConflictDoNothing();
            return yield* readExisting(input);
          }),
        ),

      markCreated: (input) =>
        withRepoError(
          "markCreated",
          Effect.gen(function* () {
            const updated = yield* db
              .update(workspaceCreateReservations)
              .set({ state: "created", workspaceId: input.workspaceId })
              .where(and(keyMatches(input), eq(workspaceCreateReservations.state, "pending")))
              .returning({ state: workspaceCreateReservations.state });
            return updated.length > 0;
          }),
        ),

      cancel: (input) =>
        withRepoError(
          "cancel",
          Effect.gen(function* () {
            yield* db
              .insert(workspaceCreateReservations)
              .values({
                ownerUserId: input.ownerUserId,
                idempotencyKey: input.idempotencyKey,
                state: "cancelled",
                cancelledAt: new Date(),
              })
              .onConflictDoUpdate({
                target: [
                  workspaceCreateReservations.ownerUserId,
                  workspaceCreateReservations.idempotencyKey,
                ],
                set: { state: "cancelled", cancelledAt: sql`now()` },
                setWhere: eq(workspaceCreateReservations.state, "pending"),
              });
            return yield* readExisting(input);
          }),
        ),

      get: (input) => withRepoError("get", read(input)),
    } satisfies WorkspaceCreateReservationRepoService;
  });

export const layer: Layer.Layer<WorkspaceCreateReservationRepo, never, SealantDB> = Layer.effect(
  WorkspaceCreateReservationRepo,
  make,
);
