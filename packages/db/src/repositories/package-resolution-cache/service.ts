import { Context, Effect, Schema } from "effect";

import { type PackageResolutionCacheEntry } from "../../schema.js";

export interface UpsertPackageResolutionCacheEntryInput {
  readonly query: string;
  readonly resolutionPayload: Record<string, unknown>;
  readonly expiresAt: Date;
}

/** @deprecated Use PackageResolutionCacheRepoService instead. */
export type PackageResolutionCacheRepository = PackageResolutionCacheRepoService;

export const packageResolutionCacheRepoOperationSchema = Schema.Literals([
  "getByQuery",
  "upsertByQuery",
]);

export class PackageResolutionCacheRepoInvariantError extends Schema.TaggedError<PackageResolutionCacheRepoInvariantError>()(
  "PackageResolutionCacheRepoInvariantError",
  {
    operation: packageResolutionCacheRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class PackageResolutionCacheRepoUnexpectedError extends Schema.TaggedError<PackageResolutionCacheRepoUnexpectedError>()(
  "PackageResolutionCacheRepoUnexpectedError",
  {
    operation: packageResolutionCacheRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const packageResolutionCacheRepoErrorSchema = Schema.Union([
  PackageResolutionCacheRepoInvariantError,
  PackageResolutionCacheRepoUnexpectedError,
]);

export type PackageResolutionCacheRepoError = typeof packageResolutionCacheRepoErrorSchema.Type;

export interface PackageResolutionCacheRepoService {
  readonly getByQuery: (
    query: string,
  ) => Effect.Effect<PackageResolutionCacheEntry | null, PackageResolutionCacheRepoError>;
  readonly upsertByQuery: (
    input: UpsertPackageResolutionCacheEntryInput,
  ) => Effect.Effect<PackageResolutionCacheEntry, PackageResolutionCacheRepoError>;
}

export class PackageResolutionCacheRepo extends Context.Service<
  PackageResolutionCacheRepo,
  PackageResolutionCacheRepoService
>()("@sealant/db/repositories/package-resolution-cache/PackageResolutionCacheRepo") {}
