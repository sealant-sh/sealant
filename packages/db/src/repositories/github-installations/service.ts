import { Context, Effect, Schema } from "effect";

import {
  type GitHubAppInstallation,
  type GitHubInstallationAccountType,
  type GitHubInstallationRepositorySelection,
  type GitHubInstallationStatus,
  type GitHubInstallationUserGrant,
} from "../../schema.js";

export interface UpsertGitHubInstallationInput {
  readonly id: string;
  readonly externalInstallationId: string;
  readonly externalAccountId?: string;
  readonly accountLogin: string;
  readonly accountType: GitHubInstallationAccountType;
  readonly targetType?: GitHubInstallationAccountType;
  readonly status?: GitHubInstallationStatus;
  readonly permissions?: Record<string, string>;
  readonly repositorySelection?: GitHubInstallationRepositorySelection;
  readonly installedAt?: Date;
  readonly suspendedAt?: Date | null;
  readonly lastSyncedAt?: Date;
}

export interface SetGitHubInstallationStatusInput {
  readonly installationId: string;
  readonly status: GitHubInstallationStatus;
  readonly suspendedAt?: Date | null;
  readonly lastSyncedAt?: Date;
}

export interface GrantGitHubInstallationToUserInput {
  readonly installationId: string;
  readonly userId: string;
  readonly grantedByUserId?: string;
  readonly grantedAt?: Date;
}

export interface RevokeGitHubInstallationGrantInput {
  readonly installationId: string;
  readonly userId: string;
  readonly revokedAt?: Date;
}

export interface ListGitHubInstallationsForUserInput {
  readonly userId: string;
  readonly status?: GitHubInstallationStatus;
}

/** @deprecated Use GitHubInstallationRepoService instead. */
export type GitHubInstallationRepository = GitHubInstallationRepoService;

export const gitHubInstallationRepoOperationSchema = Schema.Literals([
  "getInstallationByExternalId",
  "getInstallationById",
  "grantInstallationToUser",
  "listActiveInstallations",
  "listInstallationGrants",
  "listInstallationsForUser",
  "revokeInstallationGrant",
  "setInstallationStatus",
  "upsertInstallation",
  "userHasInstallationGrant",
]);

export class GitHubInstallationRepoInvariantError extends Schema.TaggedError<GitHubInstallationRepoInvariantError>()(
  "GitHubInstallationRepoInvariantError",
  {
    operation: gitHubInstallationRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class GitHubInstallationRepoUnexpectedError extends Schema.TaggedError<GitHubInstallationRepoUnexpectedError>()(
  "GitHubInstallationRepoUnexpectedError",
  {
    operation: gitHubInstallationRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const gitHubInstallationRepoErrorSchema = Schema.Union([
  GitHubInstallationRepoInvariantError,
  GitHubInstallationRepoUnexpectedError,
]);

export type GitHubInstallationRepoError = typeof gitHubInstallationRepoErrorSchema.Type;

export interface GitHubInstallationRepoService {
  readonly upsertInstallation: (
    input: UpsertGitHubInstallationInput,
  ) => Effect.Effect<GitHubAppInstallation, GitHubInstallationRepoError>;
  readonly getInstallationById: (
    id: string,
  ) => Effect.Effect<GitHubAppInstallation | undefined, GitHubInstallationRepoError>;
  readonly getInstallationByExternalId: (
    externalInstallationId: string,
  ) => Effect.Effect<GitHubAppInstallation | undefined, GitHubInstallationRepoError>;
  readonly listInstallationsForUser: (
    input: ListGitHubInstallationsForUserInput,
  ) => Effect.Effect<readonly GitHubAppInstallation[], GitHubInstallationRepoError>;
  readonly listActiveInstallations: () => Effect.Effect<
    readonly GitHubAppInstallation[],
    GitHubInstallationRepoError
  >;
  readonly setInstallationStatus: (
    input: SetGitHubInstallationStatusInput,
  ) => Effect.Effect<GitHubAppInstallation | null, GitHubInstallationRepoError>;
  readonly grantInstallationToUser: (
    input: GrantGitHubInstallationToUserInput,
  ) => Effect.Effect<GitHubInstallationUserGrant, GitHubInstallationRepoError>;
  readonly revokeInstallationGrant: (
    input: RevokeGitHubInstallationGrantInput,
  ) => Effect.Effect<GitHubInstallationUserGrant | null, GitHubInstallationRepoError>;
  readonly userHasInstallationGrant: (input: {
    readonly installationId: string;
    readonly userId: string;
  }) => Effect.Effect<boolean, GitHubInstallationRepoError>;
  readonly listInstallationGrants: (
    installationId: string,
  ) => Effect.Effect<readonly GitHubInstallationUserGrant[], GitHubInstallationRepoError>;
}

export class GitHubInstallationRepo extends Context.Service<
  GitHubInstallationRepo,
  GitHubInstallationRepoService
>()("@sealant/db/repositories/github-installations/GitHubInstallationRepo") {}
