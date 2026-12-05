import { Schema } from "effect";

import { IsoDateTime, TrimmedNonEmpty } from "../schema.js";

const NonNegativeInt = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

export const githubInstallationIdParamsSchema = Schema.Struct({
  installationId: TrimmedNonEmpty,
});

export const githubInstallationsQuerySchema = Schema.Struct({
  userId: TrimmedNonEmpty,
});

export const githubInstallationRepositoriesQuerySchema = Schema.Struct({
  userId: TrimmedNonEmpty,
  search: Schema.optional(TrimmedNonEmpty),
});

export const syncGitHubInstallationQuerySchema = Schema.Struct({
  userId: TrimmedNonEmpty,
});

export const importGitHubInstallationRequestSchema = Schema.Struct({
  userId: TrimmedNonEmpty,
  externalInstallationId: TrimmedNonEmpty,
});

export const githubInstallationSummarySchema = Schema.Struct({
  installationId: Schema.String,
  externalInstallationId: Schema.String,
  accountLogin: Schema.String,
  accountType: Schema.Literals(["organization", "user"]),
  status: Schema.Literals(["active", "suspended", "deleted"]),
  repositorySelection: Schema.Literals(["all", "selected"]),
  lastSyncedAt: Schema.optional(IsoDateTime),
});

export const githubInstallationRepositorySummarySchema = Schema.Struct({
  installationRepositoryId: Schema.String,
  installationId: Schema.String,
  repositoryId: Schema.String,
  externalRepositoryId: Schema.String,
  owner: Schema.String,
  name: Schema.String,
  fullName: Schema.String,
  defaultBranch: Schema.String,
  isPrivate: Schema.Boolean,
  isArchived: Schema.Boolean,
  lastSyncedAt: Schema.optional(IsoDateTime),
});

export const listGitHubInstallationsResponseSchema = Schema.Struct({
  items: Schema.Array(githubInstallationSummarySchema),
});

export const listGitHubInstallationRepositoriesResponseSchema = Schema.Struct({
  items: Schema.Array(githubInstallationRepositorySummarySchema),
});

export const syncGitHubInstallationResponseSchema = Schema.Struct({
  installationId: Schema.String,
  syncedRepositoryCount: NonNegativeInt,
  syncedAt: IsoDateTime,
});

export const importGitHubInstallationResponseSchema = Schema.Struct({
  installation: githubInstallationSummarySchema,
  syncedRepositoryCount: NonNegativeInt,
  syncedAt: IsoDateTime,
});

export const githubWebhookResponseSchema = Schema.Struct({
  deliveryId: Schema.String,
  status: Schema.Literals(["received", "processed", "failed", "ignored"]),
});
