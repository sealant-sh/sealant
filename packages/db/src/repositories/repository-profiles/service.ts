import { Context, Effect, Schema } from "effect";

import {
  type ProfileStatus,
  type Repository,
  type RepositoryProfile,
  type RepositoryProfileProfileLink,
  type RepositoryProfileRevision,
  type SourceProvider,
} from "../../schema.js";

export interface UpsertRepositoryInput {
  readonly id: string;
  readonly provider?: SourceProvider;
  readonly externalId?: string;
  readonly owner: string;
  readonly name: string;
  readonly defaultBranch?: string;
  readonly url?: string;
  readonly isArchived?: boolean;
  readonly lastSyncedAt?: Date;
}

export interface CreateRepositoryProfileInput {
  readonly id: string;
  readonly repositoryId: string;
  readonly name: string;
  readonly description?: string;
  readonly status?: ProfileStatus;
}

export interface CreateRepositoryProfileRevisionInput {
  readonly id: string;
  readonly repositoryProfileId: string;
  readonly version?: number;
  readonly createdByUserId?: string;
  readonly changeSummary?: string;
  readonly fingerprint: string;
  readonly runTemplate: RepositoryProfileRevision["runTemplate"];
  readonly policyConfig?: RepositoryProfileRevision["policyConfig"];
  readonly setAsActive?: boolean;
}

export interface ReplaceRepositoryProfileLinksInput {
  readonly repositoryProfileRevisionId: string;
  readonly links: readonly {
    id: string;
    profileRevisionId: string;
    precedence?: number;
    isRequired?: boolean;
  }[];
}

export interface SetActiveRepositoryProfileRevisionInput {
  readonly repositoryProfileId: string;
  readonly revisionId: string;
}

export interface ListRepositoryProfilesInput {
  readonly repositoryId: string;
  readonly status?: ProfileStatus;
  readonly limit?: number;
}

export interface RepositoryProfileRevisionBundle {
  readonly repositoryProfile: RepositoryProfile;
  readonly revision: RepositoryProfileRevision;
  readonly profileLinks: readonly RepositoryProfileProfileLink[];
}

/** @deprecated Use RepositoryProfileRepoService instead. */
export type RepositoryProfileRepository = RepositoryProfileRepoService;

export const repositoryProfileRepoOperationSchema = Schema.Literals([
  "createRepositoryProfile",
  "createRepositoryProfileRevision",
  "getRepositoryById",
  "getRepositoryByProviderExternalId",
  "getRepositoryByProviderOwnerName",
  "getRepositoryProfileRevisionBundle",
  "listRepositoryProfiles",
  "replaceRepositoryProfileLinks",
  "setActiveRepositoryProfileRevision",
  "upsertRepository",
]);

export class RepositoryProfileRepoInvariantError extends Schema.TaggedError<RepositoryProfileRepoInvariantError>()(
  "RepositoryProfileRepoInvariantError",
  {
    operation: repositoryProfileRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class RepositoryProfileRepoUnexpectedError extends Schema.TaggedError<RepositoryProfileRepoUnexpectedError>()(
  "RepositoryProfileRepoUnexpectedError",
  {
    operation: repositoryProfileRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const repositoryProfileRepoErrorSchema = Schema.Union([
  RepositoryProfileRepoInvariantError,
  RepositoryProfileRepoUnexpectedError,
]);

export type RepositoryProfileRepoError = typeof repositoryProfileRepoErrorSchema.Type;

export interface RepositoryProfileRepoService {
  readonly upsertRepository: (
    input: UpsertRepositoryInput,
  ) => Effect.Effect<Repository, RepositoryProfileRepoError>;
  readonly getRepositoryById: (
    id: string,
  ) => Effect.Effect<Repository | undefined, RepositoryProfileRepoError>;
  readonly getRepositoryByProviderExternalId: (input: {
    readonly provider: SourceProvider;
    readonly externalId: string;
  }) => Effect.Effect<Repository | undefined, RepositoryProfileRepoError>;
  readonly getRepositoryByProviderOwnerName: (input: {
    readonly provider: SourceProvider;
    readonly owner: string;
    readonly name: string;
  }) => Effect.Effect<Repository | undefined, RepositoryProfileRepoError>;
  readonly createRepositoryProfile: (
    input: CreateRepositoryProfileInput,
  ) => Effect.Effect<RepositoryProfile, RepositoryProfileRepoError>;
  readonly listRepositoryProfiles: (
    input: ListRepositoryProfilesInput,
  ) => Effect.Effect<readonly RepositoryProfile[], RepositoryProfileRepoError>;
  readonly setActiveRepositoryProfileRevision: (
    input: SetActiveRepositoryProfileRevisionInput,
  ) => Effect.Effect<RepositoryProfile | null, RepositoryProfileRepoError>;
  readonly createRepositoryProfileRevision: (
    input: CreateRepositoryProfileRevisionInput,
  ) => Effect.Effect<RepositoryProfileRevision, RepositoryProfileRepoError>;
  readonly replaceRepositoryProfileLinks: (
    input: ReplaceRepositoryProfileLinksInput,
  ) => Effect.Effect<readonly RepositoryProfileProfileLink[], RepositoryProfileRepoError>;
  readonly getRepositoryProfileRevisionBundle: (
    revisionId: string,
  ) => Effect.Effect<RepositoryProfileRevisionBundle | null, RepositoryProfileRepoError>;
}

export class RepositoryProfileRepo extends Context.Service<
  RepositoryProfileRepo,
  RepositoryProfileRepoService
>()("@sealant/db/repositories/repository-profiles/RepositoryProfileRepo") {}
