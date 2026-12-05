import { and, asc, eq, isNull } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import {
  githubAppInstallations,
  githubInstallationUserGrants,
  type GitHubAppInstallation,
  type NewGitHubAppInstallation,
  type NewGitHubInstallationUserGrant,
} from "../../schema.js";
import {
  GitHubInstallationRepo,
  type GitHubInstallationRepoError,
  GitHubInstallationRepoInvariantError,
  gitHubInstallationRepoOperationSchema,
  type GitHubInstallationRepoService,
  GitHubInstallationRepoUnexpectedError,
} from "./service.js";

type GitHubInstallationRepoOperation = typeof gitHubInstallationRepoOperationSchema.Type;

const mapGitHubInstallationRepoError = (
  operation: GitHubInstallationRepoOperation,
  cause: unknown,
): GitHubInstallationRepoError => {
  if (
    cause instanceof GitHubInstallationRepoInvariantError ||
    cause instanceof GitHubInstallationRepoUnexpectedError
  ) {
    return cause;
  }

  return new GitHubInstallationRepoUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

const withGitHubInstallationRepoError = <A, E>(
  operation: GitHubInstallationRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, GitHubInstallationRepoError> => {
  return effect.pipe(Effect.mapError((cause) => mapGitHubInstallationRepoError(operation, cause)));
};

export const make: Effect.Effect<GitHubInstallationRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      upsertInstallation: (input) =>
        withGitHubInstallationRepoError(
          "upsertInstallation",
          Effect.gen(function* () {
            const [installation] = yield* db
              .insert(githubAppInstallations)
              .values({
                id: input.id,
                externalInstallationId: input.externalInstallationId,
                ...(input.externalAccountId === undefined
                  ? {}
                  : { externalAccountId: input.externalAccountId }),
                accountLogin: input.accountLogin,
                accountType: input.accountType,
                ...(input.targetType === undefined ? {} : { targetType: input.targetType }),
                ...(input.status === undefined ? {} : { status: input.status }),
                ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
                ...(input.repositorySelection === undefined
                  ? {}
                  : { repositorySelection: input.repositorySelection }),
                ...(input.installedAt === undefined ? {} : { installedAt: input.installedAt }),
                ...(input.suspendedAt === undefined ? {} : { suspendedAt: input.suspendedAt }),
                ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
              } satisfies NewGitHubAppInstallation)
              .onConflictDoUpdate({
                target: githubAppInstallations.externalInstallationId,
                set: {
                  ...(input.externalAccountId === undefined
                    ? {}
                    : { externalAccountId: input.externalAccountId }),
                  accountLogin: input.accountLogin,
                  accountType: input.accountType,
                  ...(input.targetType === undefined ? {} : { targetType: input.targetType }),
                  ...(input.status === undefined ? {} : { status: input.status }),
                  ...(input.permissions === undefined ? {} : { permissions: input.permissions }),
                  ...(input.repositorySelection === undefined
                    ? {}
                    : { repositorySelection: input.repositorySelection }),
                  ...(input.installedAt === undefined ? {} : { installedAt: input.installedAt }),
                  ...(input.suspendedAt === undefined ? {} : { suspendedAt: input.suspendedAt }),
                  ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
                },
              })
              .returning();

            if (installation === undefined) {
              return yield* new GitHubInstallationRepoInvariantError({
                operation: "upsertInstallation",
                message: "Failed to upsert GitHub installation.",
              });
            }

            return installation;
          }),
        ),

      getInstallationById: (id) =>
        withGitHubInstallationRepoError(
          "getInstallationById",
          db.query.githubAppInstallations.findFirst({ where: { id } }),
        ),

      getInstallationByExternalId: (externalInstallationId) =>
        withGitHubInstallationRepoError(
          "getInstallationByExternalId",
          db.query.githubAppInstallations.findFirst({
            where: { externalInstallationId },
          }),
        ),

      listInstallationsForUser: (input) =>
        withGitHubInstallationRepoError(
          "listInstallationsForUser",
          Effect.gen(function* () {
            const whereClauses = [
              eq(githubInstallationUserGrants.userId, input.userId),
              isNull(githubInstallationUserGrants.revokedAt),
              ...(input.status === undefined
                ? []
                : [eq(githubAppInstallations.status, input.status)]),
            ];

            const rows = yield* db
              .select({ installation: githubAppInstallations })
              .from(githubInstallationUserGrants)
              .innerJoin(
                githubAppInstallations,
                eq(githubAppInstallations.id, githubInstallationUserGrants.installationId),
              )
              .where(and(...whereClauses))
              .orderBy(asc(githubAppInstallations.accountLogin));

            return rows.map((row: { readonly installation: GitHubAppInstallation }) => {
              return row.installation;
            });
          }),
        ),

      listActiveInstallations: () =>
        withGitHubInstallationRepoError(
          "listActiveInstallations",
          db.query.githubAppInstallations.findMany({
            where: { status: "active" },
            orderBy: { accountLogin: "asc" },
          }),
        ),

      setInstallationStatus: (input) =>
        withGitHubInstallationRepoError(
          "setInstallationStatus",
          Effect.gen(function* () {
            const [installation] = yield* db
              .update(githubAppInstallations)
              .set({
                status: input.status,
                ...(input.suspendedAt === undefined ? {} : { suspendedAt: input.suspendedAt }),
                ...(input.lastSyncedAt === undefined ? {} : { lastSyncedAt: input.lastSyncedAt }),
              })
              .where(eq(githubAppInstallations.id, input.installationId))
              .returning();

            return installation ?? null;
          }),
        ),

      grantInstallationToUser: (input) =>
        withGitHubInstallationRepoError(
          "grantInstallationToUser",
          Effect.gen(function* () {
            const [grant] = yield* db
              .insert(githubInstallationUserGrants)
              .values({
                installationId: input.installationId,
                userId: input.userId,
                ...(input.grantedByUserId === undefined
                  ? {}
                  : { grantedByUserId: input.grantedByUserId }),
                ...(input.grantedAt === undefined ? {} : { grantedAt: input.grantedAt }),
              } satisfies NewGitHubInstallationUserGrant)
              .onConflictDoUpdate({
                target: [
                  githubInstallationUserGrants.installationId,
                  githubInstallationUserGrants.userId,
                ],
                set: {
                  revokedAt: null,
                  ...(input.grantedByUserId === undefined
                    ? {}
                    : { grantedByUserId: input.grantedByUserId }),
                  grantedAt: input.grantedAt ?? new Date(),
                },
              })
              .returning();

            if (grant === undefined) {
              return yield* new GitHubInstallationRepoInvariantError({
                operation: "grantInstallationToUser",
                message: "Failed to grant GitHub installation access.",
              });
            }

            return grant;
          }),
        ),

      revokeInstallationGrant: (input) =>
        withGitHubInstallationRepoError(
          "revokeInstallationGrant",
          Effect.gen(function* () {
            const [grant] = yield* db
              .update(githubInstallationUserGrants)
              .set({
                revokedAt: input.revokedAt ?? new Date(),
              })
              .where(
                and(
                  eq(githubInstallationUserGrants.installationId, input.installationId),
                  eq(githubInstallationUserGrants.userId, input.userId),
                ),
              )
              .returning();

            return grant ?? null;
          }),
        ),

      userHasInstallationGrant: (input) =>
        withGitHubInstallationRepoError(
          "userHasInstallationGrant",
          Effect.gen(function* () {
            const [grant] = yield* db
              .select({ installationId: githubInstallationUserGrants.installationId })
              .from(githubInstallationUserGrants)
              .where(
                and(
                  eq(githubInstallationUserGrants.installationId, input.installationId),
                  eq(githubInstallationUserGrants.userId, input.userId),
                  isNull(githubInstallationUserGrants.revokedAt),
                ),
              )
              .limit(1);

            return grant !== undefined;
          }),
        ),

      listInstallationGrants: (installationId) =>
        withGitHubInstallationRepoError(
          "listInstallationGrants",
          db.query.githubInstallationUserGrants.findMany({
            where: { installationId },
            orderBy: { userId: "asc" },
          }),
        ),
    } satisfies GitHubInstallationRepoService;
  },
);

export const layer: Layer.Layer<GitHubInstallationRepo, never, SealantDB> = Layer.effect(
  GitHubInstallationRepo,
  make,
);
