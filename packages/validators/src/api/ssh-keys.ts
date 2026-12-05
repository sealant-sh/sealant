import { Schema } from "effect";

import { TrimmedNonEmpty } from "../schema.js";

/*
Browser-safe mirrors of the ssh-keys sealant API contract (packages/api-contracts). Used by the
web tRPC router + settings UI. Key parsing/fingerprinting itself lives in the Node-only subpath
`@sealant/validators/ssh-public-key` — the API is the authoritative parser; these schemas only
shape requests/responses.
*/

export const createSshKeyRequestSchema = Schema.Struct({
  ownerUserId: TrimmedNonEmpty,
  name: Schema.optional(Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))),
  publicKey: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(16_384)),
});

export const sshKeyIdParamsSchema = Schema.Struct({
  sshKeyId: TrimmedNonEmpty,
});

export const sshKeySummarySchema = Schema.Struct({
  sshKeyId: Schema.String,
  ownerUserId: Schema.String,
  name: Schema.String,
  algorithm: Schema.String,
  fingerprint: Schema.String,
  createdAt: Schema.String,
});

export const listSshKeysResponseSchema = Schema.Struct({
  items: Schema.Array(sshKeySummarySchema),
});

export type SshKeySummary = typeof sshKeySummarySchema.Type;
export type ListSshKeysResponse = typeof listSshKeysResponseSchema.Type;
