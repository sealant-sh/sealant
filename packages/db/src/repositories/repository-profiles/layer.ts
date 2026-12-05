import { and, asc, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  repositories,
  repositoryProfileProfileLinks,
  repositoryProfileRevisions,
  repositoryProfiles,
  type NewRepository,
  type NewRepositoryProfile,
  type NewRepositoryProfileProfileLink,
  type NewRepositoryProfileRevision,
} from "../../schema.js";
import {
  RepositoryProfileRepo,
  type RepositoryProfileRepoError,
  RepositoryProfileRepoInvariantError,
  repositoryProfileRepoOperationSchema,
  type RepositoryProfileRepoService,
  RepositoryProfileRepoUnexpectedError,
} from "./service.js";

type RepositoryProfileRepoOperation = typeof repositoryProfileRepoOperationSchema.Type;

const mapRepositoryProfileRepoError = (
  operation: RepositoryProfileRepoOperation,
  cause: unknown,
): RepositoryProfileRepoError => {
  if (
    cause instanceof RepositoryProfileRepoInvariantError ||
    cause instanceof RepositoryProfileRepoUnexpectedError
  ) {
    return cause;
  }

  return new RepositoryProfileRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withRepositoryProfileRepoError = <A, E>(
  operation: RepositoryProfileRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, RepositoryProfileRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapRepositoryProfileRepoError(operation, cause)));
};

export const make: Effect.Effect<RepositoryProfileRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      upsertRepository: (input) =>
        withRepositoryProfileRepoError(
          "upsertRepository",
          Effect.gen(function* () {
            const [repository] = yield* db
              .insert(repositories)
              .values({
                id: input.id,
                ...(input.provider === undefined ? {} : { provider: input.provider }),
                ...(input.externalId === undefined ? {} : { externalId: input.externalId }),
                owner: input.owner,
                name: input.name,
                ...(input.defaultBranch === undefined
                  ? {}
                  : { defaultBranch: input.defaultBranch }),
                ...(input.url === undefined ? {} : { url: input.url }),
                ...(input.isArchived === undefined ? {} : { isArchived: input.isArchived }),
                ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
              } satisfies NewRepository)
              .onConflictDoUpdate({
                target: repositories.id,
                set: {
                  ...(input.provider === undefined ? {} : { provider: input.provider }),
                  ...(input.externalId === undefined ? {} : { externalId: input.externalId }),
                  owner: input.owner,
                  name: input.name,
                  ...(input.defaultBranch === undefined
                    ? {}
                    : { defaultBranch: input.defaultBranch }),
                  ...(input.url === undefined ? {} : { url: input.url }),
                  ...(input.isArchived === undefined ? {} : { isArchived: input.isArchived }),
                  ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
                },
              })
              .returning();

            if (repository === undefined) {
              return yield* new RepositoryProfileRepoInvariantError({
                operation: "upsertRepository",
                message: "Failed to upsert repository.",
              });
            }

            return repository;
          }),
        ),

      getRepositoryById: (id) =>
        withRepositoryProfileRepoError(
          "getRepositoryById",
          db.query.repositories.findFirst({ where: { id } }),
        ),

      getRepositoryByProviderExternalId: (input) =>
        withRepositoryProfileRepoError(
          "getRepositoryByProviderExternalId",
          Effect.gen(function* () {
            const [repository] = yield* db
              .select()
              .from(repositories)
              .where(
                and(
                  eq(repositories.provider, input.provider),
                  eq(repositories.externalId, input.externalId),
                ),
              )
              .limit(1);

            return repository;
          }),
        ),

      getRepositoryByProviderOwnerName: (input) =>
        withRepositoryProfileRepoError(
          "getRepositoryByProviderOwnerName",
          Effect.gen(function* () {
            const [repository] = yield* db
              .select()
              .from(repositories)
              .where(
                and(
                  eq(repositories.provider, input.provider),
                  eq(repositories.owner, input.owner),
                  eq(repositories.name, input.name),
                ),
              )
              .limit(1);

            return repository;
          }),
        ),

      createRepositoryProfile: (input) =>
        withRepositoryProfileRepoError(
          "createRepositoryProfile",
          Effect.gen(function* () {
            const [profile] = yield* db
              .insert(repositoryProfiles)
              .values({
                id: input.id,
                repositoryId: input.repositoryId,
                name: input.name,
                ...(input.description === undefined ? {} : { description: input.description }),
                ...(input.status === undefined ? {} : { status: input.status }),
              } satisfies NewRepositoryProfile)
              .returning();

            if (profile === undefined) {
              return yield* new RepositoryProfileRepoInvariantError({
                operation: "createRepositoryProfile",
                message: "Failed to create repository profile.",
              });
            }

            return profile;
          }),
        ),

      listRepositoryProfiles: (input) =>
        withRepositoryProfileRepoError(
          "listRepositoryProfiles",
          Effect.gen(function* () {
            const limit = input.limit ?? 100;

            if (input.status === undefined) {
              return yield* db
                .select()
                .from(repositoryProfiles)
                .where(eq(repositoryProfiles.repositoryId, input.repositoryId))
                .orderBy(asc(repositoryProfiles.createdAt))
                .limit(limit);
            }

            return yield* db
              .select()
              .from(repositoryProfiles)
              .where(
                and(
                  eq(repositoryProfiles.repositoryId, input.repositoryId),
                  eq(repositoryProfiles.status, input.status),
                ),
              )
              .orderBy(asc(repositoryProfiles.createdAt))
              .limit(limit);
          }),
        ),

      setActiveRepositoryProfileRevision: (input) =>
        withRepositoryProfileRepoError(
          "setActiveRepositoryProfileRevision",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [revision] = yield* tx
                .select({ id: repositoryProfileRevisions.id })
                .from(repositoryProfileRevisions)
                .where(
                  and(
                    eq(repositoryProfileRevisions.id, input.revisionId),
                    eq(repositoryProfileRevisions.repositoryProfileId, input.repositoryProfileId),
                  ),
                )
                .limit(1);

              if (revision === undefined) {
                return null;
              }

              const [updated] = yield* tx
                .update(repositoryProfiles)
                .set({ activeRevisionId: input.revisionId })
                .where(eq(repositoryProfiles.id, input.repositoryProfileId))
                .returning();

              return updated ?? null;
            }),
          ),
        ),

      createRepositoryProfileRevision: (input) =>
        withRepositoryProfileRepoError(
          "createRepositoryProfileRevision",
          db.transaction((tx) =>
            Effect.gen(function* () {
              const [profile] = yield* tx
                .select({ id: repositoryProfiles.id })
                .from(repositoryProfiles)
                .where(eq(repositoryProfiles.id, input.repositoryProfileId))
                .limit(1);

              if (profile === undefined) {
                return yield* new RepositoryProfileRepoInvariantError({
                  operation: "createRepositoryProfileRevision",
                  message: `Repository profile not found: ${input.repositoryProfileId}`,
                });
              }

              const [versionRow] = yield* tx
                .select({
                  maxVersion: sql<number>`coalesce(max(${repositoryProfileRevisions.version}), 0)`,
                })
                .from(repositoryProfileRevisions)
                .where(
                  eq(repositoryProfileRevisions.repositoryProfileId, input.repositoryProfileId),
                );

              const version = input.version ?? (versionRow?.maxVersion ?? 0) + 1;
              const [revision] = yield* tx
                .insert(repositoryProfileRevisions)
                .values({
                  id: input.id,
                  repositoryProfileId: input.repositoryProfileId,
                  version,
                  ...(input.createdByUserId === undefined
                    ? {}
                    : { createdByUserId: input.createdByUserId }),
                  ...(input.changeSummary === undefined
                    ? {}
                    : { changeSummary: input.changeSummary }),
                  fingerprint: input.fingerprint,
                  runTemplate: input.runTemplate,
                  ...(input.policyConfig === undefined ? {} : { policyConfig: input.policyConfig }),
                } satisfies NewRepositoryProfileRevision)
                .returning();

              if (revision === undefined) {
                return yield* new RepositoryProfileRepoInvariantError({
                  operation: "createRepositoryProfileRevision",
                  message: "Failed to create repository profile revision.",
                });
              }

              if (input.setAsActive ?? true) {
                yield* tx
                  .update(repositoryProfiles)
                  .set({ activeRevisionId: revision.id })
                  .where(eq(repositoryProfiles.id, input.repositoryProfileId));
              }

              return revision;
            }),
          ),
        ),

      replaceRepositoryProfileLinks: (input) =>
        withRepositoryProfileRepoError(
          "replaceRepositoryProfileLinks",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* tx
                .delete(repositoryProfileProfileLinks)
                .where(
                  eq(
                    repositoryProfileProfileLinks.repositoryProfileRevisionId,
                    input.repositoryProfileRevisionId,
                  ),
                );

              if (input.links.length === 0) {
                return [];
              }

              return yield* tx
                .insert(repositoryProfileProfileLinks)
                .values(
                  input.links.map((link) => {
                    return {
                      id: link.id,
                      repositoryProfileRevisionId: input.repositoryProfileRevisionId,
                      profileRevisionId: link.profileRevisionId,
                      ...(link.precedence === undefined ? {} : { precedence: link.precedence }),
                      ...(link.isRequired === undefined ? {} : { isRequired: link.isRequired }),
                    } satisfies NewRepositoryProfileProfileLink;
                  }),
                )
                .returning();
            }),
          ),
        ),

      getRepositoryProfileRevisionBundle: (revisionId) =>
        withRepositoryProfileRepoError(
          "getRepositoryProfileRevisionBundle",
          Effect.gen(function* () {
            const revision = yield* db.query.repositoryProfileRevisions.findFirst({
              where: { id: revisionId },
              with: {
                repositoryProfile: true,
                profileLinks: {
                  orderBy: { precedence: "asc", profileRevisionId: "asc" },
                },
              },
            });

            if (revision === undefined) {
              return null;
            }

            if (revision.repositoryProfile === null) {
              return null;
            }

            return {
              repositoryProfile: revision.repositoryProfile,
              revision,
              profileLinks: revision.profileLinks,
            };
          }),
        ),
    } satisfies RepositoryProfileRepoService;
  },
);

export const layer: Layer.Layer<RepositoryProfileRepo, never, SealantDB> = Layer.effect(
  RepositoryProfileRepo,
  make,
);
