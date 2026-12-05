import { and, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";
import { SealantDB } from "../../client/service.js";
import { inferenceUsage } from "../../schema/control-plane.js";
import { InferenceUsageRepo, InferenceUsageRepoError } from "./service.js";

const withRepoError = <A, E>(operation: string, effect: Effect.Effect<A, E>) =>
  effect.pipe(
    Effect.mapError(
      (cause) =>
        new InferenceUsageRepoError({
          operation,
          message: cause instanceof Error ? cause.message : `${operation} failed.`,
          cause,
        }),
    ),
  );

export const make: Effect.Effect<InferenceUsageRepo["Service"], never, SealantDB> = Effect.gen(function* () {
      const db = yield* SealantDB;
      return {
        tokensOn: (ownerUserId, day) =>
          withRepoError(
            "tokensOn",
            Effect.gen(function* () {
              const [row] = yield* db
                .select({
                  inputTokens: inferenceUsage.inputTokens,
                  outputTokens: inferenceUsage.outputTokens,
                })
                .from(inferenceUsage)
                .where(
                  and(eq(inferenceUsage.ownerUserId, ownerUserId), eq(inferenceUsage.day, day)),
                )
                .limit(1);
              return row === undefined ? 0 : row.inputTokens + row.outputTokens;
            }),
          ),
        record: (input) =>
          withRepoError(
            "record",
            Effect.gen(function* () {
              yield* db
                .insert(inferenceUsage)
                .values({
                  ownerUserId: input.ownerUserId,
                  day: input.day,
                  exchanges: 1,
                  inputTokens: input.inputTokens,
                  outputTokens: input.outputTokens,
                })
                .onConflictDoUpdate({
                  target: [inferenceUsage.ownerUserId, inferenceUsage.day],
                  set: {
                    exchanges: sql`${inferenceUsage.exchanges} + 1`,
                    inputTokens: sql`${inferenceUsage.inputTokens} + ${input.inputTokens}`,
                    outputTokens: sql`${inferenceUsage.outputTokens} + ${input.outputTokens}`,
                    updatedAt: new Date(),
                  },
                });
            }),
          ),
      };
    });

export const layer: Layer.Layer<InferenceUsageRepo, never, SealantDB> = Layer.effect(InferenceUsageRepo, make);
