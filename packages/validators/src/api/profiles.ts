import { Schema } from "effect";

import { TrimmedNonEmpty } from "../schema.js";
import {
  connectedAccountProviderSchema,
  connectedAccountSummarySchema,
} from "./connected-accounts.js";

/*
Browser-safe mirrors of the profiles sealant API contract (packages/api-contracts). Used by the
web tRPC router + profile "agents" UI. Bindings embed connected-account summaries only — never
secret material. Note: the connect-time `setProfileCredentialBindingRequestSchema` (with
`profileId` in the body) lives in ./connected-accounts.js; the schema here mirrors the HTTP body
of `PUT /v1/profiles/:profileId/credential-bindings`, where the profile id travels in the URL.
*/

export const profileStatusSchema = Schema.Literals(["active", "archived"]);

export const profileSummarySchema = Schema.Struct({
  profileId: Schema.String,
  ownerUserId: Schema.String,
  slug: Schema.String,
  name: Schema.String,
  description: Schema.NullOr(Schema.String),
  status: profileStatusSchema,
  activeRevisionId: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

export const listProfilesResponseSchema = Schema.Struct({
  items: Schema.Array(profileSummarySchema),
});

export const profileCredentialBindingWithAccountSchema = Schema.Struct({
  profileId: Schema.String,
  provider: connectedAccountProviderSchema,
  connectedAccountId: Schema.String,
  account: connectedAccountSummarySchema,
});

export const listProfileCredentialBindingsResponseSchema = Schema.Struct({
  items: Schema.Array(profileCredentialBindingWithAccountSchema),
});

export const setProfileCredentialBindingBodySchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
  provider: connectedAccountProviderSchema,
  // null clears the binding for that provider.
  connectedAccountId: Schema.NullOr(TrimmedNonEmpty),
});

export type ProfileStatus = typeof profileStatusSchema.Type;
export type ProfileSummary = typeof profileSummarySchema.Type;
export type ListProfilesResponse = typeof listProfilesResponseSchema.Type;
export type ProfileCredentialBindingWithAccount =
  typeof profileCredentialBindingWithAccountSchema.Type;
export type ListProfileCredentialBindingsResponse =
  typeof listProfileCredentialBindingsResponseSchema.Type;
export type SetProfileCredentialBindingBody = typeof setProfileCredentialBindingBodySchema.Type;
