import { Context, Effect, Schema } from "effect";

import { type GitHubInstallationRepository } from "../../schema.js";

export interface UpsertGitHubInstallationRepositoryInput {
  readonly id: string;
  readonly installationId: string;
  readonly repositoryId: string;
  readonly externalRepositoryId: string;
  readonly owner: string;
  readonly name: string;
  readonly fullName?: string;
  readonly defaultBranch?: string;
  readonly isPrivate?: boolean;
  readonly isArchived?: boolean;
  readonly pushedAt?: Date;
  readonly lastSyncedAt?: Date;
  readonly removedAt?: Date | null;
}

export interface ListGitHubInstallationRepositoriesInput {
  readonly installationId: string;
  readonly includeRemoved?: boolean;
  readonly search?: string;
}

export interface ListGitHubRepositoriesForUserInput {
  readonly userId: string;
  readonly installationId?: string;
  readonly search?: string;
}

/** @deprecated Use GitHubInstallationRepositoryCacheRepoService instead. */
export type GitHubInstallationRepositoryCacheRepository =
  GitHubInstallationRepositoryCacheRepoService;

export const gitHubInstallationRepositoryCacheRepoOperationSchema = Schema.Literals([
  "getInstallationRepositoryByExternalRepoId",
  "getInstallationRepositoryById",
  "getInstallationRepositoryByRepoId",
  "listRepositoriesForInstallation",
  "listRepositoriesForUser",
  "markInstallationRepositoriesRemoved",
  "upsertInstallationRepository",
]);

export class GitHubInstallationRepositoryCacheRepoInvariantError extends Schema.TaggedError<GitHubInstallationRepositoryCacheRepoInvariantError>()(
  "GitHubInstallationRepositoryCacheRepoInvariantError",
  {
    operation: gitHubInstallationRepositoryCacheRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class GitHubInstallationRepositoryCacheRepoUnexpectedError extends Schema.TaggedError<GitHubInstallationRepositoryCacheRepoUnexpectedError>()(
  "GitHubInstallationRepositoryCacheRepoUnexpectedError",
  {
    operation: gitHubInstallationRepositoryCacheRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const gitHubInstallationRepositoryCacheRepoErrorSchema = Schema.Union([
  GitHubInstallationRepositoryCacheRepoInvariantError,
  GitHubInstallationRepositoryCacheRepoUnexpectedError,
]);

export type GitHubInstallationRepositoryCacheRepoError =
  typeof gitHubInstallationRepositoryCacheRepoErrorSchema.Type;

export interface GitHubInstallationRepositoryCacheRepoService {
  readonly upsertInstallationRepository: (
    input: UpsertGitHubInstallationRepositoryInput,
  ) => Effect.Effect<GitHubInstallationRepository, GitHubInstallationRepositoryCacheRepoError>;
  readonly markInstallationRepositoriesRemoved: (input: {
    readonly installationId: string;
    readonly preservedExternalRepositoryIds: readonly string[];
    readonly removedAt?: Date;
  }) => Effect.Effect<number, GitHubInstallationRepositoryCacheRepoError>;
  readonly listRepositoriesForInstallation: (
    input: ListGitHubInstallationRepositoriesInput,
  ) => Effect.Effect<
    readonly GitHubInstallationRepository[],
    GitHubInstallationRepositoryCacheRepoError
  >;
  readonly listRepositoriesForUser: (
    input: ListGitHubRepositoriesForUserInput,
  ) => Effect.Effect<
    readonly GitHubInstallationRepository[],
    GitHubInstallationRepositoryCacheRepoError
  >;
  readonly getInstallationRepositoryById: (
    id: string,
  ) => Effect.Effect<
    GitHubInstallationRepository | undefined,
    GitHubInstallationRepositoryCacheRepoError
  >;
  readonly getInstallationRepositoryByRepoId: (input: {
    readonly installationId: string;
    readonly repositoryId: string;
  }) => Effect.Effect<
    GitHubInstallationRepository | undefined,
    GitHubInstallationRepositoryCacheRepoError
  >;
  readonly getInstallationRepositoryByExternalRepoId: (input: {
    readonly installationId: string;
    readonly externalRepositoryId: string;
  }) => Effect.Effect<
    GitHubInstallationRepository | undefined,
    GitHubInstallationRepositoryCacheRepoError
  >;
}

export class GitHubInstallationRepositoryCacheRepo extends Context.Service<
  GitHubInstallationRepositoryCacheRepo,
  GitHubInstallationRepositoryCacheRepoService
>()(
  "@sealant/db/repositories/github-installation-repositories/GitHubInstallationRepositoryCacheRepo",
) {}
