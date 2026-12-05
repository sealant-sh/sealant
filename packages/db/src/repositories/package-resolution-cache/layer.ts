import { eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  packageResolutionCacheEntries,
  type NewPackageResolutionCacheEntry,
} from "../../schema.js";
import {
  PackageResolutionCacheRepo,
  type PackageResolutionCacheRepoError,
  PackageResolutionCacheRepoInvariantError,
  packageResolutionCacheRepoOperationSchema,
  type PackageResolutionCacheRepoService,
  PackageResolutionCacheRepoUnexpectedError,
} from "./service.js";

type PackageResolutionCacheRepoOperation = typeof packageResolutionCacheRepoOperationSchema.Type;

const mapPackageResolutionCacheRepoError = (
  operation: PackageResolutionCacheRepoOperation,
  cause: unknown,
): PackageResolutionCacheRepoError => {
  if (
    cause instanceof PackageResolutionCacheRepoInvariantError ||
    cause instanceof PackageResolutionCacheRepoUnexpectedError
  ) {
    return cause;
  }

  return new PackageResolutionCacheRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withPackageResolutionCacheRepoError = <A, E>(
  operation: PackageResolutionCacheRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, PackageResolutionCacheRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => mapPackageResolutionCacheRepoError(operation, cause)),
  );
};

export const make: Effect.Effect<PackageResolutionCacheRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;

    return {
      getByQuery: (query) =>
        withPackageResolutionCacheRepoError(
          "getByQuery",
          Effect.gen(function* () {
            // Atomic read+touch: increment the hit counter in a single statement so concurrent
            // reads cannot lose updates, and so a "read" never leaves a half-applied write.
            const [entry] = yield* db
              .update(packageResolutionCacheEntries)
              .set({
                lastUsedAt: new Date(),
                hitCount: sql`${packageResolutionCacheEntries.hitCount} + 1`,
              })
              .where(eq(packageResolutionCacheEntries.query, query))
              .returning();

            return entry ?? null;
          }),
        ),

      upsertByQuery: (input) =>
        withPackageResolutionCacheRepoError(
          "upsertByQuery",
          Effect.gen(function* () {
            const now = new Date();
            const [entry] = yield* db
              .insert(packageResolutionCacheEntries)
              .values({
                query: input.query,
                resolutionPayload: input.resolutionPayload,
                fetchedAt: now,
                expiresAt: input.expiresAt,
                lastUsedAt: now,
                hitCount: 0,
              } satisfies NewPackageResolutionCacheEntry)
              .onConflictDoUpdate({
                target: packageResolutionCacheEntries.query,
                set: {
                  resolutionPayload: input.resolutionPayload,
                  fetchedAt: now,
                  expiresAt: input.expiresAt,
                  lastUsedAt: now,
                },
              })
              .returning();

            if (entry === undefined) {
              return yield* new PackageResolutionCacheRepoInvariantError({
                operation: "upsertByQuery",
                message: "Failed to upsert package resolution cache entry.",
              });
            }

            return entry;
          }),
        ),
    } satisfies PackageResolutionCacheRepoService;
  });

export const layer: Layer.Layer<PackageResolutionCacheRepo, never, SealantDB> = Layer.effect(
  PackageResolutionCacheRepo,
  make,
);
