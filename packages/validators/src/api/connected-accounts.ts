import { Schema } from "effect";

import { NonEmpty, TrimmedNonEmpty } from "../schema.js";

/*
Browser-safe mirrors of the connected-accounts sealant API contract (packages/api-contracts).
Used by the web tRPC router + settings UI. Secret material only ever flows INTO the API via
`createConnectedAccountRequestSchema.secret`; no response schema ever includes it.
*/

export const connectedAccountProviderSchema = Schema.Literals([
  "claude",
  "codex",
  "github",
  "antigravity",
  "pi",
  "opencode",
]);

export const connectedAccountStatusSchema = Schema.Literals(["active", "invalid", "archived"]);

export const connectedAccountLoginClassSchema = Schema.Literals(["subscription", "api-key"]);

export const connectedAccountLoginSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("subscription") }),
  Schema.Struct({
    kind: Schema.Literal("api-key"),
    suffix: NonEmpty,
    endpointHost: Schema.optional(NonEmpty),
  }),
]);

export const connectedAccountSummarySchema = Schema.Struct({
  connectedAccountId: Schema.String,
  ownerUserId: Schema.String,
  provider: connectedAccountProviderSchema,
  name: Schema.String,
  // "oauth-token" | "credentials-json" (claude) | "auth-json" (codex) | "api-key" (claude, codex) |
  // "gh-cli-token" (github).
  kind: Schema.String,
  status: connectedAccountStatusSchema,
  // NON-secret display/ops data (claude token suffix, codex account id/email, github login+scopes).
  metadata: Schema.Record(Schema.String, Schema.Unknown),
  connectedAt: Schema.String,
  updatedAt: Schema.String,
  lastUsedAt: Schema.NullOr(Schema.String),
  lastSyncedAt: Schema.NullOr(Schema.String),
  // Claude and Codex only; absent from older control planes.
  login: Schema.optional(connectedAccountLoginSchema),
});

const connectAccountRequestFields = {
  provider: connectedAccountProviderSchema,
  name: Schema.optional(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  accountId: Schema.optional(TrimmedNonEmpty),
  // Claude and Codex only: the login class the secret must be, refused otherwise.
  login: Schema.optional(connectedAccountLoginClassSchema),
  // Provider-shaped plaintext: claude setup-token, API key or verbatim .credentials.json
  // contents / verbatim codex auth.json contents or an OpenAI API key / github token. Encrypted
  // server-side; never stored or echoed back as-is.
  secret: NonEmpty,
};

const nameOrAccountId = Schema.makeFilter<{
  readonly name?: string | undefined;
  readonly accountId?: string | undefined;
}>(
  (request) =>
    request.name === undefined ||
    request.accountId === undefined || {
      path: ["accountId"],
      issue: "Name the account to connect or give its accountId, not both.",
    },
);

export const connectAccountRequestSchema = Schema.Struct(connectAccountRequestFields).check(
  nameOrAccountId,
);

export const createConnectedAccountRequestSchema = Schema.Struct({
  ...connectAccountRequestFields,
  // Same trust model as ssh-keys: the internal API trusts the caller-supplied owner; the web
  // server injects the session user id.
  ownerUserId: TrimmedNonEmpty,
}).check(nameOrAccountId);

export const connectedAccountIdParamsSchema = Schema.Struct({
  connectedAccountId: TrimmedNonEmpty,
});

export const listConnectedAccountsResponseSchema = Schema.Struct({
  items: Schema.Array(connectedAccountSummarySchema),
  // Whether the owner ever connected an API key; absent from older control planes.
  hasApiKeyHistory: Schema.optional(Schema.Boolean),
});

export const profileCredentialBindingSchema = Schema.Struct({
  profileId: Schema.String,
  provider: connectedAccountProviderSchema,
  connectedAccountId: Schema.String,
});

export const setProfileCredentialBindingRequestSchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
  profileId: TrimmedNonEmpty,
  provider: connectedAccountProviderSchema,
  // null clears the binding for that provider.
  connectedAccountId: Schema.NullOr(TrimmedNonEmpty),
});

export type ConnectedAccountProvider = typeof connectedAccountProviderSchema.Type;
export type ConnectedAccountStatus = typeof connectedAccountStatusSchema.Type;
export type ConnectedAccountLogin = typeof connectedAccountLoginSchema.Type;
export type ConnectedAccountSummary = typeof connectedAccountSummarySchema.Type;
export type CreateConnectedAccountRequest = typeof createConnectedAccountRequestSchema.Type;
export type ListConnectedAccountsResponse = typeof listConnectedAccountsResponseSchema.Type;
export type ProfileCredentialBinding = typeof profileCredentialBindingSchema.Type;
export type SetProfileCredentialBindingRequest =
  typeof setProfileCredentialBindingRequestSchema.Type;

export { agentAuthJsonForUpload } from "@sealant/api-contracts";
