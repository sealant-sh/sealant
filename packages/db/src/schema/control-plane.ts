import type { NewWorkspace as NewWorkspaceSpec } from "@sealant/validators";
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  primaryKey,
  snakeCase,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { user } from "./auth.js";

// Client-level `casing: "snake_case"` no longer exists, so re-apply snake_case at the
// table level to keep implicit column names mapping to snake_case db columns.
const pgTable = snakeCase.table;

export const sourceProviderValues = ["github", "gitlab", "generic"] as const;
export type SourceProvider = (typeof sourceProviderValues)[number];

export const profileStatusValues = ["active", "archived"] as const;
export type ProfileStatus = (typeof profileStatusValues)[number];

export const workspaceAttemptStatusValues = [
  "queued",
  "running",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export type WorkspaceAttemptStatus = (typeof workspaceAttemptStatusValues)[number];

export const workspaceAttemptTriggerTypeValues = ["manual", "schedule", "api", "retry"] as const;
export type WorkspaceAttemptTriggerType = (typeof workspaceAttemptTriggerTypeValues)[number];

export const workspaceStatusValues = ["queued", "running", "ready", "failed", "stopped"] as const;
export type WorkspaceStatus = (typeof workspaceStatusValues)[number];

export const workspaceRunLinkRelationValues = ["launch", "rebuild", "retry", "resume"] as const;

// A `run` is one HARNESS EXECUTION inside a workspace (the SDK's `harness.run()`), distinct from a
// `workspace_attempt` (one workspace *provisioning*). Runs own the execution record: the telemetry tables
// key their `run_id` FK here. One workspace can host many runs (interactive sessions); a one-shot run
// maps 1:1 to its launch attempt.
export const runStatusValues = ["queued", "running", "completed", "failed", "cancelled"] as const;
export const runModeValues = ["one-shot", "interactive"] as const;
export type WorkspaceRunLinkRelation = (typeof workspaceRunLinkRelationValues)[number];

export const profileSshKeyPurposeValues = ["login", "git-auth", "git-signing"] as const;
export type ProfileSshKeyPurpose = (typeof profileSshKeyPurposeValues)[number];

export const connectedAccountProviderValues = [
  "claude",
  "codex",
  "github",
  "antigravity",
  "pi",
  "opencode",
] as const;
export type ConnectedAccountProvider = (typeof connectedAccountProviderValues)[number];

export const connectedAccountStatusValues = ["active", "invalid", "archived"] as const;
export type ConnectedAccountStatus = (typeof connectedAccountStatusValues)[number];

export const githubInstallationAccountTypeValues = ["organization", "user"] as const;
export type GitHubInstallationAccountType = (typeof githubInstallationAccountTypeValues)[number];

export const githubInstallationStatusValues = ["active", "suspended", "deleted"] as const;
export type GitHubInstallationStatus = (typeof githubInstallationStatusValues)[number];

export const githubInstallationRepositorySelectionValues = ["all", "selected"] as const;
export type GitHubInstallationRepositorySelection =
  (typeof githubInstallationRepositorySelectionValues)[number];

export const githubWebhookDeliveryStatusValues = [
  "received",
  "processed",
  "failed",
  "ignored",
] as const;
export type GitHubWebhookDeliveryStatus = (typeof githubWebhookDeliveryStatusValues)[number];

export const repositories = pgTable(
  "repositories",
  {
    id: text().primaryKey(),
    provider: text({ enum: sourceProviderValues }).notNull().default("generic"),
    externalId: text("external_id"),
    owner: text().notNull(),
    name: text().notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    url: text(),
    isArchived: boolean("is_archived").notNull().default(false),
    lastSyncedAt: timestamp("last_synced_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("repositories_provider_owner_name_idx").on(table.provider, table.owner, table.name),
    uniqueIndex("repositories_provider_external_id_idx").on(table.provider, table.externalId),
    index("repositories_owner_name_idx").on(table.owner, table.name),
    index("repositories_last_synced_at_idx").on(table.lastSyncedAt),
  ],
);

export const githubAppInstallations = pgTable(
  "github_app_installations",
  {
    id: text().primaryKey(),
    provider: text({ enum: sourceProviderValues }).notNull().default("github"),
    externalInstallationId: text("external_installation_id").notNull(),
    externalAccountId: text("external_account_id"),
    accountLogin: text("account_login").notNull(),
    accountType: text("account_type", { enum: githubInstallationAccountTypeValues }).notNull(),
    targetType: text("target_type", { enum: githubInstallationAccountTypeValues }),
    status: text({ enum: githubInstallationStatusValues }).notNull().default("active"),
    permissions: jsonb()
      .$type<Record<string, string>>()
      .notNull()
      .$defaultFn(() => ({})),
    repositorySelection: text("repository_selection", {
      enum: githubInstallationRepositorySelectionValues,
    })
      .notNull()
      .default("all"),
    installedAt: timestamp("installed_at", { mode: "date", withTimezone: true }),
    suspendedAt: timestamp("suspended_at", { mode: "date", withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("github_app_installations_external_installation_id_idx").on(
      table.externalInstallationId,
    ),
    index("github_app_installations_account_login_idx").on(table.accountLogin),
    index("github_app_installations_status_idx").on(table.status),
    index("github_app_installations_last_synced_at_idx").on(table.lastSyncedAt),
  ],
);

export const githubInstallationRepositories = pgTable(
  "github_installation_repositories",
  {
    id: text().primaryKey(),
    installationId: text("installation_id")
      .notNull()
      .references(() => githubAppInstallations.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    externalRepositoryId: text("external_repository_id").notNull(),
    owner: text().notNull(),
    name: text().notNull(),
    fullName: text("full_name").notNull(),
    defaultBranch: text("default_branch").notNull().default("main"),
    isPrivate: boolean("is_private").notNull().default(true),
    isArchived: boolean("is_archived").notNull().default(false),
    pushedAt: timestamp("pushed_at", { mode: "date", withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    removedAt: timestamp("removed_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("github_installation_repositories_installation_external_repo_idx").on(
      table.installationId,
      table.externalRepositoryId,
    ),
    uniqueIndex("github_installation_repositories_installation_repository_id_idx").on(
      table.installationId,
      table.repositoryId,
    ),
    index("github_installation_repositories_full_name_idx").on(table.fullName),
    index("github_installation_repositories_removed_at_idx").on(table.removedAt),
    index("github_installation_repositories_last_synced_at_idx").on(table.lastSyncedAt),
  ],
);

export const githubInstallationUserGrants = pgTable(
  "github_installation_user_grants",
  {
    installationId: text("installation_id")
      .notNull()
      .references(() => githubAppInstallations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    grantedByUserId: text("granted_by_user_id").references(() => user.id, { onDelete: "set null" }),
    grantedAt: timestamp("granted_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    primaryKey({ columns: [table.installationId, table.userId] }),
    index("github_installation_user_grants_user_id_revoked_at_idx").on(
      table.userId,
      table.revokedAt,
    ),
    index("github_installation_user_grants_installation_id_revoked_at_idx").on(
      table.installationId,
      table.revokedAt,
    ),
  ],
);

export const githubWebhookDeliveries = pgTable(
  "github_webhook_deliveries",
  {
    id: text().primaryKey(),
    deliveryId: text("delivery_id").notNull(),
    eventType: text("event_type").notNull(),
    action: text(),
    installationExternalId: text("installation_external_id"),
    payload: jsonb().$type<Record<string, unknown>>(),
    receivedAt: timestamp("received_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    processedAt: timestamp("processed_at", { mode: "date", withTimezone: true }),
    status: text({ enum: githubWebhookDeliveryStatusValues }).notNull().default("received"),
    errorMessage: text("error_message"),
  },
  (table) => [
    uniqueIndex("github_webhook_deliveries_delivery_id_idx").on(table.deliveryId),
    index("github_webhook_deliveries_event_type_received_at_idx").on(
      table.eventType,
      table.receivedAt,
    ),
    index("github_webhook_deliveries_status_received_at_idx").on(table.status, table.receivedAt),
  ],
);

export const profiles = pgTable(
  "profiles",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    slug: text().notNull(),
    name: text().notNull(),
    description: text(),
    status: text({ enum: profileStatusValues }).notNull().default("active"),
    activeRevisionId: text("active_revision_id"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("profiles_owner_user_id_slug_idx").on(table.ownerUserId, table.slug),
    index("profiles_owner_user_id_status_idx").on(table.ownerUserId, table.status),
    index("profiles_active_revision_id_idx").on(table.activeRevisionId),
  ],
);

export const profileRevisions = pgTable(
  "profile_revisions",
  {
    id: text().primaryKey(),
    profileId: text("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    version: integer().notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    changeSummary: text("change_summary"),
    fingerprint: text().notNull(),
    configPatch: jsonb("config_patch").$type<Partial<NewWorkspaceSpec>>().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("profile_revisions_profile_id_version_idx").on(table.profileId, table.version),
    uniqueIndex("profile_revisions_profile_id_fingerprint_idx").on(
      table.profileId,
      table.fingerprint,
    ),
    index("profile_revisions_created_by_user_id_idx").on(table.createdByUserId),
    index("profile_revisions_created_at_idx").on(table.createdAt),
  ],
);

export const profileEnvVars = pgTable(
  "profile_env_vars",
  {
    id: text().primaryKey(),
    profileRevisionId: text("profile_revision_id")
      .notNull()
      .references(() => profileRevisions.id, { onDelete: "cascade" }),
    key: text().notNull(),
    value: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("profile_env_vars_profile_revision_id_key_idx").on(
      table.profileRevisionId,
      table.key,
    ),
    index("profile_env_vars_profile_revision_id_idx").on(table.profileRevisionId),
  ],
);

export const secrets = pgTable(
  "secrets",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text().notNull(),
    description: text(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("secrets_owner_user_id_name_idx").on(table.ownerUserId, table.name),
    index("secrets_owner_user_id_idx").on(table.ownerUserId),
  ],
);

export const secretVersions = pgTable(
  "secret_versions",
  {
    id: text().primaryKey(),
    secretId: text("secret_id")
      .notNull()
      .references(() => secrets.id, { onDelete: "cascade" }),
    version: integer().notNull(),
    encryptedValue: text("encrypted_value").notNull(),
    encryptionKeyId: text("encryption_key_id"),
    valueSha256: text("value_sha256").notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("secret_versions_secret_id_version_idx").on(table.secretId, table.version),
    index("secret_versions_created_by_user_id_idx").on(table.createdByUserId),
    index("secret_versions_secret_id_created_at_idx").on(table.secretId, table.createdAt),
  ],
);

export const profileSecretBindings = pgTable(
  "profile_secret_bindings",
  {
    id: text().primaryKey(),
    profileRevisionId: text("profile_revision_id")
      .notNull()
      .references(() => profileRevisions.id, { onDelete: "cascade" }),
    targetKey: text("target_key").notNull(),
    secretId: text("secret_id")
      .notNull()
      .references(() => secrets.id),
    secretVersionId: text("secret_version_id").references(() => secretVersions.id),
    isRequired: boolean("is_required").notNull().default(true),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("profile_secret_bindings_profile_revision_id_target_key_idx").on(
      table.profileRevisionId,
      table.targetKey,
    ),
    index("profile_secret_bindings_secret_id_idx").on(table.secretId),
    index("profile_secret_bindings_profile_revision_id_idx").on(table.profileRevisionId),
  ],
);

export const sshKeys = pgTable(
  "ssh_keys",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text().notNull(),
    publicKey: text("public_key").notNull(),
    privateKeySecretId: text("private_key_secret_id").references(() => secrets.id),
    passphraseSecretId: text("passphrase_secret_id").references(() => secrets.id),
    fingerprint: text().notNull(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("ssh_keys_owner_user_id_fingerprint_idx").on(table.ownerUserId, table.fingerprint),
    index("ssh_keys_owner_user_id_name_idx").on(table.ownerUserId, table.name),
    // The gateway resolves an offered key to its owner by fingerprint alone, so an active
    // fingerprint must be globally unique — otherwise key -> principal is ambiguous. Partial so
    // archived keys don't block re-registration (including by a different user).
    uniqueIndex("ssh_keys_fingerprint_active_idx")
      .on(table.fingerprint)
      .where(sql`archived_at IS NULL`),
  ],
);

export const profileSshSettings = pgTable(
  "profile_ssh_settings",
  {
    profileRevisionId: text("profile_revision_id")
      .primaryKey()
      .references(() => profileRevisions.id, { onDelete: "cascade" }),
    enabled: boolean().notNull().default(false),
    listenPort: integer("listen_port").notNull().default(2222),
    hostAllowlist: jsonb("host_allowlist")
      .$type<string[]>()
      .notNull()
      .$defaultFn(() => []),
    sessionTimeoutMinutes: integer("session_timeout_minutes"),
    authorizedKeysRef: text("authorized_keys_ref"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [index("profile_ssh_settings_enabled_idx").on(table.enabled)],
);

export const profileSshKeyBindings = pgTable(
  "profile_ssh_key_bindings",
  {
    profileRevisionId: text("profile_revision_id")
      .notNull()
      .references(() => profileRevisions.id, { onDelete: "cascade" }),
    sshKeyId: text("ssh_key_id")
      .notNull()
      .references(() => sshKeys.id),
    purpose: text({ enum: profileSshKeyPurposeValues }).notNull().default("login"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({
      columns: [table.profileRevisionId, table.sshKeyId, table.purpose],
    }),
    index("profile_ssh_key_bindings_ssh_key_id_idx").on(table.sshKeyId),
  ],
);

/*
Connected accounts: bring-your-own provider credentials (Claude setup-token, Codex auth.json,
GitHub gh-CLI token). The secret payload is sealed with AES-256-GCM by @sealant/credentials
(`encrypted_payload` + `encryption_key_id`); `payload_sha256` enables change detection without
decryption and `metadata` carries ONLY non-secret display/ops data. `createdAt` doubles as the
design doc's `connected_at` (when the credential was connected/replaced).
*/
export const connectedAccounts = pgTable(
  "connected_accounts",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text({ enum: connectedAccountProviderValues }).notNull(),
    // Multiple accounts per provider are allowed; (owner, provider, name) is unique while active.
    name: text().notNull().default("default"),
    // "oauth-token" | "credentials-json" (claude) | "auth-json" (codex) | "api-key" (claude,
    // codex) | "gh-cli-token" (github).
    kind: text().notNull(),
    status: text({ enum: connectedAccountStatusValues }).notNull().default("active"),
    encryptedPayload: text("encrypted_payload").notNull(),
    encryptionKeyId: text("encryption_key_id").notNull(),
    payloadSha256: text("payload_sha256").notNull(),
    credentialRevision: integer("credential_revision").notNull().default(1),
    metadata: jsonb()
      .$type<Record<string, unknown>>()
      .notNull()
      .$defaultFn(() => ({})),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true }),
    lastSyncedAt: timestamp("last_synced_at", { mode: "date", withTimezone: true }),
    invalidAt: timestamp("invalid_at", { mode: "date", withTimezone: true }),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
    // One refresh per login at a time, across every worker (docs/connected-accounts-design.md §6a):
    // a keep-fresh pass claims the row until this instant; a crashed pass's claim lapses on its own.
    refreshClaimedUntil: timestamp("refresh_claimed_until", { mode: "date", withTimezone: true }),
    // When this account first stored an API key. Never cleared, not by a replace with a
    // subscription nor by an archive: it is the owner's key history.
    apiKeyConnectedAt: timestamp("api_key_connected_at", { mode: "date", withTimezone: true }),
    // A Codex auth.json row stored before an API key had its own kind: its `kind` may say
    // subscription while its payload is a key. Cleared once the payload is read and its kind
    // written from it, or a write names the kind.
    kindUnchecked: boolean("kind_unchecked").notNull().default(false),
  },
  (table) => [
    // Partial so archived rows don't block reconnecting under the same name.
    uniqueIndex("connected_accounts_owner_provider_name_active_idx")
      .on(table.ownerUserId, table.provider, table.name)
      .where(sql`archived_at IS NULL`),
    index("connected_accounts_owner_provider_status_idx").on(
      table.ownerUserId,
      table.provider,
      table.status,
    ),
    // The target of connected_account_defaults' foreign key, which names all three.
    unique("connected_accounts_id_owner_provider_key").on(
      table.id,
      table.ownerUserId,
      table.provider,
    ),
  ],
);

export const connectedAccountDefaults = pgTable(
  "connected_account_defaults",
  {
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    provider: text({ enum: connectedAccountProviderValues }).notNull(),
    connectedAccountId: text("connected_account_id"),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.ownerUserId, table.provider] }),
    foreignKey({
      name: "connected_account_defaults_account_fkey",
      columns: [table.connectedAccountId, table.ownerUserId, table.provider],
      foreignColumns: [
        connectedAccounts.id,
        connectedAccounts.ownerUserId,
        connectedAccounts.provider,
      ],
    }).onDelete("cascade"),
  ],
);

/*
The profile "bundle" piece: one connected account per provider per profile. Profile-level (not
revision-level) on purpose — a connected account is a live identity pointer, and re-linking or
rotating it must not fork a revision or change a fingerprint. No cascade on the account FK:
archiving an account is handled at the app level so bindings surface as "needs reconnect".
*/
export const profileConnectedAccounts = pgTable(
  "profile_connected_accounts",
  {
    profileId: text("profile_id")
      .notNull()
      .references(() => profiles.id, { onDelete: "cascade" }),
    provider: text({ enum: connectedAccountProviderValues }).notNull(),
    connectedAccountId: text("connected_account_id")
      .notNull()
      .references(() => connectedAccounts.id),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.profileId, table.provider] }),
    index("profile_connected_accounts_connected_account_id_idx").on(table.connectedAccountId),
  ],
);

export const repositoryProfiles = pgTable(
  "repository_profiles",
  {
    id: text().primaryKey(),
    repositoryId: text("repository_id")
      .notNull()
      .references(() => repositories.id, { onDelete: "cascade" }),
    name: text().notNull(),
    description: text(),
    status: text({ enum: profileStatusValues }).notNull().default("active"),
    activeRevisionId: text("active_revision_id"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    uniqueIndex("repository_profiles_repository_id_name_idx").on(table.repositoryId, table.name),
    index("repository_profiles_repository_id_status_idx").on(table.repositoryId, table.status),
    index("repository_profiles_active_revision_id_idx").on(table.activeRevisionId),
  ],
);

export const repositoryProfileRevisions = pgTable(
  "repository_profile_revisions",
  {
    id: text().primaryKey(),
    repositoryProfileId: text("repository_profile_id")
      .notNull()
      .references(() => repositoryProfiles.id, { onDelete: "cascade" }),
    version: integer().notNull(),
    createdByUserId: text("created_by_user_id").references(() => user.id, { onDelete: "set null" }),
    changeSummary: text("change_summary"),
    fingerprint: text().notNull(),
    runTemplate: jsonb("run_template").$type<Partial<NewWorkspaceSpec>>().notNull(),
    policyConfig: jsonb("policy_config").$type<Record<string, unknown>>(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex("repository_profile_revisions_repository_profile_id_version_idx").on(
      table.repositoryProfileId,
      table.version,
    ),
    uniqueIndex("repository_profile_revisions_profile_id_fingerprint_idx").on(
      table.repositoryProfileId,
      table.fingerprint,
    ),
    index("repository_profile_revisions_created_at_idx").on(table.createdAt),
  ],
);

export const repositoryProfileProfileLinks = pgTable(
  "repository_profile_profile_links",
  {
    id: text().primaryKey(),
    repositoryProfileRevisionId: text("repository_profile_revision_id")
      .notNull()
      .references(() => repositoryProfileRevisions.id, { onDelete: "cascade" }),
    profileRevisionId: text("profile_revision_id")
      .notNull()
      .references(() => profileRevisions.id),
    precedence: integer().notNull().default(0),
    isRequired: boolean("is_required").notNull().default(true),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    uniqueIndex(
      "repository_profile_profile_links_repository_profile_revision_id_profile_revision_id_idx",
    ).on(table.repositoryProfileRevisionId, table.profileRevisionId),
    index("repository_profile_profile_links_profile_revision_id_idx").on(table.profileRevisionId),
  ],
);

export const workspaceAttempts = pgTable(
  "workspace_attempts",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id").references(() => repositories.id, { onDelete: "set null" }),
    repositoryProfileRevisionId: text("repository_profile_revision_id").references(
      () => repositoryProfileRevisions.id,
      { onDelete: "set null" },
    ),
    profileRevisionId: text("profile_revision_id").references(() => profileRevisions.id, {
      onDelete: "set null",
    }),
    status: text({ enum: workspaceAttemptStatusValues }).notNull().default("queued"),
    triggerType: text("trigger_type", { enum: workspaceAttemptTriggerTypeValues })
      .notNull()
      .default("manual"),
    triggerRef: text("trigger_ref"),
    requestedByUserId: text("requested_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    retryOfRunId: text("retry_of_run_id"),
    cancelReason: text("cancel_reason"),
    queuedAt: timestamp("queued_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true }),
    finishedAt: timestamp("finished_at", { mode: "date", withTimezone: true }),
    durationMs: integer("duration_ms"),
    /**
     * The caller's immutable identity for the ONE physical executor this attempt launches (the
     * control plane that owns the capture store mints it before create, and binds the session's
     * capture token and every seal the executor makes to it). A stop's completion attestation
     * that names a launch must name this one. Null when the create named none.
     */
    launchId: text("launch_id"),
    /**
     * The control scope the create named for this attempt's executor: the subdirectory of the
     * control root it mounts at `/run/sealant`, where the caller binds `capture.sock` and
     * `session.sock`. Unique for all time, so no two executors ever share one. Null when the
     * create named none (the executor's scope is then its container name).
     */
    controlScope: text("control_scope"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("workspace_attempts_control_scope_idx").on(table.controlScope),
    index("workspace_attempts_owner_user_id_status_created_at_idx").on(
      table.ownerUserId,
      table.status,
      table.createdAt,
    ),
    index("workspace_attempts_repository_id_created_at_idx").on(
      table.repositoryId,
      table.createdAt,
    ),
    index("workspace_attempts_profile_revision_id_created_at_idx").on(
      table.profileRevisionId,
      table.createdAt,
    ),
    index("workspace_attempts_repository_profile_revision_id_created_at_idx").on(
      table.repositoryProfileRevisionId,
      table.createdAt,
    ),
    index("workspace_attempts_status_started_at_idx").on(table.status, table.startedAt),
  ],
);

export const workspaces = pgTable(
  "workspaces",
  {
    id: text().primaryKey(),
    name: text().notNull().default(""),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    repositoryId: text("repository_id").references(() => repositories.id, { onDelete: "set null" }),
    repositoryProfileRevisionId: text("repository_profile_revision_id").references(
      () => repositoryProfileRevisions.id,
      { onDelete: "set null" },
    ),
    profileRevisionId: text("profile_revision_id").references(() => profileRevisions.id, {
      onDelete: "set null",
    }),
    requestedByUserId: text("requested_by_user_id").references(() => user.id, {
      onDelete: "set null",
    }),
    status: text({ enum: workspaceStatusValues }).notNull().default("queued"),
    latestRunId: text("latest_run_id").references(() => workspaceAttempts.id, {
      onDelete: "set null",
    }),
    // TTL: when set, the workspace's live runtime is eligible for the worker reaper once this
    // instant passes. NULL = never expires. Stamped at create (default TTL or per-create override)
    // and by `workspace.expire()`.
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true }),
    // Live bindings of a standby / bindable-mount workspace (sealantd ADR-0014): which subdirectory
    // of each root the declared path points at. Re-supplied to the daemon on every launch.
    binds: jsonb()
      .$type<readonly { readonly mountPath: string; readonly subpath: string }[]>()
      .notNull()
      .default([]),
    // The caller's idempotency key for the create that made this workspace: a repeated create of
    // the same owner with the same key returns this workspace instead of making another, and the
    // owner can look it up by the key after losing the create's answer. Unique per owner.
    idempotencyKey: text("idempotency_key"),
    // The Linux user the SSH gateway runs this workspace's SSH sessions as (a login name or a
    // decimal uid, never root; Mend's per-person layout names the launcher's). NULL: root, as
    // before. Set at create (`sshUser`) and changed by its owner (`PUT .../ssh-user`).
    sshUser: text("ssh_user"),
  },
  (table) => [
    uniqueIndex("workspaces_owner_idempotency_key_idx").on(table.ownerUserId, table.idempotencyKey),
    index("workspaces_owner_user_id_status_created_at_idx").on(
      table.ownerUserId,
      table.status,
      table.createdAt,
    ),
    index("workspaces_repository_id_created_at_idx").on(table.repositoryId, table.createdAt),
    uniqueIndex("workspaces_latest_run_id_idx").on(table.latestRunId),
  ],
);

export const workspaceCreateReservationStateValues = ["pending", "created", "cancelled"] as const;

export type WorkspaceCreateReservationState =
  (typeof workspaceCreateReservationStateValues)[number];

/**
 * The durable record of an idempotent create, per owner and key: `pending` from the moment a
 * create with the key starts until it commits (`created`, in the same transaction as the
 * workspace, its attempt and its launch job), or `cancelled` — by the owner, who lost the create's
 * answer and wants to be sure it never launches. A cancelled key refuses every later create with
 * it, including a delayed delivery of the original request; a created key replays its workspace.
 * Exactly one of `created` and `cancelled` wins: both transitions are fenced on `pending` (or an
 * absent row).
 */
export const workspaceCreateReservations = pgTable(
  "workspace_create_reservations",
  {
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text({ enum: workspaceCreateReservationStateValues }).notNull(),
    /** The workspace the create made (once `created`). */
    workspaceId: text("workspace_id"),
    /** The launch identity the create named. */
    launchId: text("launch_id"),
    cancelledAt: timestamp("cancelled_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.ownerUserId, table.idempotencyKey] })],
);

export type WorkspaceCreateReservation = typeof workspaceCreateReservations.$inferSelect;

export const workspaceRunLinks = pgTable(
  "workspace_run_links",
  {
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => workspaceAttempts.id, { onDelete: "cascade" }),
    relation: text({ enum: workspaceRunLinkRelationValues }).notNull().default("launch"),
    linkedAt: timestamp("linked_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    primaryKey({ columns: [table.workspaceId, table.runId] }),
    uniqueIndex("workspace_run_links_run_id_idx").on(table.runId),
    index("workspace_run_links_workspace_id_linked_at_idx").on(table.workspaceId, table.linkedAt),
  ],
);

// ---------------------------------------------------------------------------------------------
// RUNS — one harness execution inside a workspace. The execution record (telemetry_*) keys its
// run_id FK here. A run references the workspace it ran in and the provisioning attempt that hosted
// it. One workspace can host many runs; a one-shot run maps 1:1 to its launch attempt.
// ---------------------------------------------------------------------------------------------
export interface RunFileChange {
  readonly path: string;
  readonly change: "added" | "modified" | "deleted" | "renamed";
  readonly oldPath?: string;
}

/**
 * The command a run ran in the workspace: its executable and cwd. Its arguments are never stored
 * (`args` is always empty; `argCount` and `argLengths` describe them): the worker receives the
 * full command in the job, and nothing reads it back from here.
 */
export interface RunExecCommandRecord {
  readonly executable: string;
  readonly args: readonly string[];
  readonly argCount?: number;
  readonly argLengths?: readonly number[];
  readonly cwd?: string;
}

export const runs = pgTable(
  "runs",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    attemptId: text("attempt_id").references(() => workspaceAttempts.id, { onDelete: "set null" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    harnessId: text("harness_id").notNull(),
    mode: text({ enum: runModeValues }).notNull().default("one-shot"),
    status: text({ enum: runStatusValues }).notNull().default("queued"),
    prompt: text(),
    // The invocation the run executes: executable and cwd, never its arguments (see
    // RunExecCommandRecord). A trigger withholds arguments from any writer.
    command: jsonb().$type<RunExecCommandRecord>(),
    // Opaque caller-provided correlation bag ({ projectId, sessionId, ... }): stored verbatim,
    // echoed on reads, no platform-side semantics.
    metadata: jsonb().$type<Record<string, unknown>>(),
    // The Linux user the run's processes were started as (`user` on an exec or a session, Mend's
    // ADR 0016): the login name or uid the caller named, nothing else of the process. Null: the
    // workspace's own user.
    processUser: text("process_user"),
    exitCode: integer("exit_code"),
    // The POSIX number of the signal that ended the run's program, when one did (it then has no
    // exit code). Both null on a completed run: nothing recorded how it ended.
    exitSignal: integer("exit_signal"),
    errorMessage: text("error_message"),
    // The run's resulting file diff + change list, captured server-side when the run executes.
    diff: text(),
    changedFiles: jsonb("changed_files").$type<RunFileChange[]>(),
    // When reading the run's changes ran and failed (diff and changed files then stay null): a
    // failed reading is told apart from a run no reading ran for.
    changesReadFailedAt: timestamp("changes_read_failed_at", { mode: "date", withTimezone: true }),
    startedAt: timestamp("started_at", { mode: "date", withTimezone: true }),
    finishedAt: timestamp("finished_at", { mode: "date", withTimezone: true }),
    // When run-record retention deleted this run's record (SEALANT_RUN_RECORD_RETENTION_DAYS).
    recordDeletedAt: timestamp("record_deleted_at", { mode: "date", withTimezone: true }),
    // The caller's idempotency key for the create that made this run (`RunOptions.idempotencyKey`):
    // a repeated create of the same owner with the same key answers this run instead of starting
    // another. Unique per owner.
    idempotencyKey: text("idempotency_key"),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("runs_owner_idempotency_key_idx").on(table.ownerUserId, table.idempotencyKey),
    index("runs_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    index("runs_owner_user_id_status_created_at_idx").on(
      table.ownerUserId,
      table.status,
      table.createdAt,
    ),
    index("runs_attempt_id_idx").on(table.attemptId),
    // Run-record retention finds the finished runs whose record it has not deleted yet.
    index("runs_record_retention_idx")
      .on(table.finishedAt)
      .where(sql`${table.finishedAt} is not null and ${table.recordDeletedAt} is null`),
  ],
);

/** A W3C trace context as a dispatch keeps it (`TraceCarrier` in @sealant/observability). */
export interface RunExecDispatchTrace {
  readonly traceparent: string;
  readonly tracestate?: string | undefined;
}

// ---------------------------------------------------------------------------------------------
// RUN-EXEC DISPATCHES — a run the worker executes, from its creation until it settles. Written in
// the same transaction as its run, so a run that says `queued` always has its execution waiting
// here. The row is the work: the queue message that wakes a worker carries only the run id.
//
// Unclaimed, it holds what the worker runs (`payload`: the command and its arguments, which the
// run row never keeps). A worker claims it in the same transaction that moves its run to
// `running`; the claim clears the payload, so arguments are kept only while nothing has started.
// The claim holds a lease the worker renews while the run executes; a lease that lapses means the
// worker is gone, and the worker's reaper fails the run (its outcome is unknown, and it is never
// started again). The row is deleted when the run settles.
// ---------------------------------------------------------------------------------------------
export const runExecDispatches = pgTable(
  "run_exec_dispatches",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    // The message kind (`workspace.run-exec.requested`, `...-as-user.requested`): a worker claims
    // only kinds it can read.
    kind: text().notNull(),
    payload: jsonb().$type<object>(),
    trace: jsonb().$type<RunExecDispatchTrace>(),
    // The claim: one worker's, made once. Null while unclaimed.
    claimedBy: text("claimed_by"),
    claimedAt: timestamp("claimed_at", { mode: "date", withTimezone: true }),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    // When a wake-up was last sent for it; the reaper sends another when an unclaimed one waits.
    wokenAt: timestamp("woken_at", { mode: "date", withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [
    // Unclaimed rows carry the payload; a claimed row carries none, and holds a lease.
    check(
      "run_exec_dispatches_claim_shape",
      sql`(${table.claimedBy} is null and ${table.claimedAt} is null and ${table.leaseExpiresAt} is null and ${table.payload} is not null)
        or (${table.claimedBy} is not null and ${table.claimedAt} is not null and ${table.leaseExpiresAt} is not null and ${table.payload} is null)`,
    ),
    index("run_exec_dispatches_unclaimed_idx")
      .on(table.wokenAt)
      .where(sql`${table.claimedBy} is null`),
    index("run_exec_dispatches_lease_idx")
      .on(table.leaseExpiresAt)
      .where(sql`${table.claimedBy} is not null`),
  ],
);

// ---------------------------------------------------------------------------------------------
// WORKSPACE SESSIONS — durable rows for interactive PTY sessions. The daemon owns the live PTY
// (sessions survive control-connection drops); this row is the control plane's durable handle:
// find the daemon session by id from any process, report lifecycle, and anchor the session's run
// (whose telemetry carries the byte-exact, sequence-keyed output that makes reattach possible).
// ---------------------------------------------------------------------------------------------
export const workspaceSessionStatusValues = ["starting", "running", "exited", "failed"] as const;
export const workspaceSessionModeValues = ["pty", "pipe"] as const;
export type WorkspaceSessionMode = (typeof workspaceSessionModeValues)[number];
export type WorkspaceSessionStatus = (typeof workspaceSessionStatusValues)[number];

export const workspaceSessions = pgTable(
  "workspace_sessions",
  {
    id: text().primaryKey(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    // The interactive run recording this session; its record serves scrollback + resume.
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    // Daemon-side identifiers (valid while the workspace runtime is alive).
    daemonSessionId: text("daemon_session_id"),
    daemonProcessId: text("daemon_process_id"),
    // What the session runs: only argv[0], the program. Its arguments are never stored (they can
    // carry secrets): `arg_count` and `arg_lengths` (UTF-8 bytes each) describe them, and a
    // trigger withholds them from any writer.
    argv: jsonb().$type<readonly string[]>().notNull(),
    argCount: integer("arg_count"),
    argLengths: jsonb("arg_lengths").$type<readonly number[]>(),
    cwd: text(),
    cols: integer().notNull(),
    rows: integer().notNull(),
    // Leader wiring: a pseudoterminal (interactive) or plain stdio pipes (protocol processes).
    mode: text({ enum: workspaceSessionModeValues }).notNull().default("pty"),
    status: text({ enum: workspaceSessionStatusValues }).notNull().default("starting"),
    exitCode: integer("exit_code"),
    exitSignal: integer("exit_signal"),
    errorMessage: text("error_message"),
    // Opaque caller-provided correlation bag: stored verbatim, echoed on reads, no semantics.
    metadata: jsonb().$type<Record<string, unknown>>(),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    updatedAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date())
      .$onUpdate(() => new Date()),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true }),
  },
  (table) => [
    index("workspace_sessions_workspace_id_created_at_idx").on(table.workspaceId, table.createdAt),
    index("workspace_sessions_owner_user_id_status_idx").on(table.ownerUserId, table.status),
    index("workspace_sessions_run_id_idx").on(table.runId),
  ],
);

// ---------------------------------------------------------------------------------------------
// ACCESS TOKENS — scoped bearer tokens for the session surface. Only the SHA-256 hash of the
// secret is stored. Scopes are the enforcement primitive Mend's pairing flow mints against:
// `session:read` (stream/status/scrollback), `session:input` (input/resize/signal), and
// `workspace:exec` (open sessions, exec, start runs). A token may optionally be narrowed to one
// workspace. Endpoints outside the session surface keep the pre-auth owner model untouched.
// ---------------------------------------------------------------------------------------------
export const accessTokenScopeValues = ["session:read", "session:input", "workspace:exec"] as const;
export type AccessTokenScope = (typeof accessTokenScopeValues)[number];

export const accessTokens = pgTable(
  "access_tokens",
  {
    id: text().primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    name: text(),
    // SHA-256 hex of the bearer secret; the secret itself is returned once at mint and never stored.
    tokenHash: text("token_hash").notNull().unique(),
    scopes: jsonb().$type<readonly AccessTokenScope[]>().notNull(),
    // When set, the token is valid only for this workspace.
    workspaceId: text("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp({ mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [index("access_tokens_owner_user_id_idx").on(table.ownerUserId)],
);

/**
 * Inference spend per owner per UTC day (CORE-04): what the daily token budget is read from. One
 * row per owner and day, added to when an exchange reports its usage. Counts only; no prompt, no
 * model output, no account.
 */
export const inferenceUsage = pgTable(
  "inference_usage",
  {
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => user.id, { onDelete: "cascade" }),
    /** UTC calendar day, `YYYY-MM-DD`. */
    day: text().notNull(),
    exchanges: integer().notNull().default(0),
    inputTokens: bigint("input_tokens", { mode: "number" }).notNull().default(0),
    outputTokens: bigint("output_tokens", { mode: "number" }).notNull().default(0),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
  },
  (table) => [primaryKey({ columns: [table.ownerUserId, table.day] })],
);

export const workspaceAttemptSnapshots = pgTable("workspace_attempt_snapshots", {
  runId: text("run_id")
    .primaryKey()
    .references(() => workspaceAttempts.id, { onDelete: "cascade" }),
  userSpecPayload: jsonb("user_spec_payload").$type<NewWorkspaceSpec>().notNull(),
  resolvedSpecPayload: jsonb("resolved_spec_payload").$type<NewWorkspaceSpec>().notNull(),
  blueprintPayload: jsonb("blueprint_payload").$type<NewWorkspaceSpec>().notNull(),
  profileConfigSnapshot: jsonb("profile_config_snapshot").$type<Record<string, unknown>>(),
  repositoryProfileConfigSnapshot: jsonb("repository_profile_config_snapshot").$type<
    Record<string, unknown>
  >(),
  createdAt: timestamp({ mode: "date", withTimezone: true })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const packageResolutionCacheEntries = pgTable(
  "package_resolution_cache_entries",
  {
    query: text().primaryKey(),
    resolutionPayload: jsonb("resolution_payload").$type<Record<string, unknown>>().notNull(),
    fetchedAt: timestamp("fetched_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true })
      .notNull()
      .$defaultFn(() => new Date()),
    hitCount: integer("hit_count").notNull().default(0),
  },
  (table) => [
    index("package_resolution_cache_entries_expires_at_idx").on(table.expiresAt),
    index("package_resolution_cache_entries_last_used_at_idx").on(table.lastUsedAt),
  ],
);

export type Repository = typeof repositories.$inferSelect;
export type NewRepository = typeof repositories.$inferInsert;

export type GitHubAppInstallation = typeof githubAppInstallations.$inferSelect;
export type NewGitHubAppInstallation = typeof githubAppInstallations.$inferInsert;

export type GitHubInstallationRepository = typeof githubInstallationRepositories.$inferSelect;
export type NewGitHubInstallationRepository = typeof githubInstallationRepositories.$inferInsert;

export type GitHubInstallationUserGrant = typeof githubInstallationUserGrants.$inferSelect;
export type NewGitHubInstallationUserGrant = typeof githubInstallationUserGrants.$inferInsert;

export type GitHubWebhookDelivery = typeof githubWebhookDeliveries.$inferSelect;
export type NewGitHubWebhookDelivery = typeof githubWebhookDeliveries.$inferInsert;

export type Profile = typeof profiles.$inferSelect;
export type NewProfile = typeof profiles.$inferInsert;

export type ProfileRevision = typeof profileRevisions.$inferSelect;
export type NewProfileRevision = typeof profileRevisions.$inferInsert;

export type ProfileEnvVar = typeof profileEnvVars.$inferSelect;
export type NewProfileEnvVar = typeof profileEnvVars.$inferInsert;

export type Secret = typeof secrets.$inferSelect;
export type NewSecret = typeof secrets.$inferInsert;

export type SecretVersion = typeof secretVersions.$inferSelect;
export type NewSecretVersion = typeof secretVersions.$inferInsert;

export type ProfileSecretBinding = typeof profileSecretBindings.$inferSelect;
export type NewProfileSecretBinding = typeof profileSecretBindings.$inferInsert;

export type SshKey = typeof sshKeys.$inferSelect;
export type NewSshKey = typeof sshKeys.$inferInsert;

export type ProfileSshSetting = typeof profileSshSettings.$inferSelect;
export type NewProfileSshSetting = typeof profileSshSettings.$inferInsert;

export type ProfileSshKeyBinding = typeof profileSshKeyBindings.$inferSelect;
export type NewProfileSshKeyBinding = typeof profileSshKeyBindings.$inferInsert;

export type ConnectedAccount = typeof connectedAccounts.$inferSelect;
export type NewConnectedAccount = typeof connectedAccounts.$inferInsert;

export type ConnectedAccountDefault = typeof connectedAccountDefaults.$inferSelect;

export type ProfileConnectedAccount = typeof profileConnectedAccounts.$inferSelect;
export type NewProfileConnectedAccount = typeof profileConnectedAccounts.$inferInsert;

export type RepositoryProfile = typeof repositoryProfiles.$inferSelect;
export type NewRepositoryProfile = typeof repositoryProfiles.$inferInsert;

export type RepositoryProfileRevision = typeof repositoryProfileRevisions.$inferSelect;
export type NewRepositoryProfileRevision = typeof repositoryProfileRevisions.$inferInsert;

export type RepositoryProfileProfileLink = typeof repositoryProfileProfileLinks.$inferSelect;
export type NewRepositoryProfileProfileLink = typeof repositoryProfileProfileLinks.$inferInsert;

export type WorkspaceAttempt = typeof workspaceAttempts.$inferSelect;
export type NewWorkspaceAttempt = typeof workspaceAttempts.$inferInsert;

export type Workspace = typeof workspaces.$inferSelect;
export type NewWorkspace = typeof workspaces.$inferInsert;

export type WorkspaceRunLink = typeof workspaceRunLinks.$inferSelect;
export type NewWorkspaceRunLink = typeof workspaceRunLinks.$inferInsert;

export type Run = typeof runs.$inferSelect;
export type NewRun = typeof runs.$inferInsert;
export type RunStatus = (typeof runStatusValues)[number];
export type RunMode = (typeof runModeValues)[number];

export type RunExecDispatch = typeof runExecDispatches.$inferSelect;

export type WorkspaceSession = typeof workspaceSessions.$inferSelect;
export type NewWorkspaceSession = typeof workspaceSessions.$inferInsert;

export type AccessToken = typeof accessTokens.$inferSelect;
export type NewAccessToken = typeof accessTokens.$inferInsert;

export type WorkspaceAttemptSnapshot = typeof workspaceAttemptSnapshots.$inferSelect;
export type NewWorkspaceAttemptSnapshot = typeof workspaceAttemptSnapshots.$inferInsert;

export type PackageResolutionCacheEntry = typeof packageResolutionCacheEntries.$inferSelect;
export type NewPackageResolutionCacheEntry = typeof packageResolutionCacheEntries.$inferInsert;
