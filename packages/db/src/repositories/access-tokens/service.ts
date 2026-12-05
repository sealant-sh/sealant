import { Context, Effect, Schema } from "effect";

import { type AccessToken, type AccessTokenScope } from "../../schema.js";

export interface CreateAccessTokenInput {
  readonly id: string;
  readonly ownerUserId: string;
  readonly tokenHash: string;
  readonly scopes: readonly AccessTokenScope[];
  readonly name?: string;
  readonly workspaceId?: string;
  readonly expiresAt?: Date;
}

export const accessTokenRepoOperationSchema = Schema.Literals([
  "createToken",
  "getTokenByHash",
  "getTokenById",
  "listTokens",
  "revokeToken",
]);

export class AccessTokenRepoInvariantError extends Schema.TaggedError<AccessTokenRepoInvariantError>()(
  "AccessTokenRepoInvariantError",
  {
    operation: accessTokenRepoOperationSchema,
    message: Schema.String,
  },
) {}

export class AccessTokenRepoUnexpectedError extends Schema.TaggedError<AccessTokenRepoUnexpectedError>()(
  "AccessTokenRepoUnexpectedError",
  {
    operation: accessTokenRepoOperationSchema,
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const accessTokenRepoErrorSchema = Schema.Union([
  AccessTokenRepoInvariantError,
  AccessTokenRepoUnexpectedError,
]);

export type AccessTokenRepoError = typeof accessTokenRepoErrorSchema.Type;

export interface AccessTokenRepoService {
  readonly createToken: (
    input: CreateAccessTokenInput,
  ) => Effect.Effect<AccessToken, AccessTokenRepoError>;
  readonly getTokenByHash: (
    tokenHash: string,
  ) => Effect.Effect<AccessToken | undefined, AccessTokenRepoError>;
  readonly getTokenById: (
    id: string,
  ) => Effect.Effect<AccessToken | undefined, AccessTokenRepoError>;
  readonly listTokens: (
    ownerUserId: string,
  ) => Effect.Effect<readonly AccessToken[], AccessTokenRepoError>;
  /**
   * Revokes the owner's token with this id, however many tokens the owner has; `null` when the
   * owner has no such token. A token revoked before keeps the time it was first revoked.
   */
  readonly revokeToken: (input: {
    readonly id: string;
    readonly ownerUserId: string;
  }) => Effect.Effect<AccessToken | null, AccessTokenRepoError>;
}

export class AccessTokenRepo extends Context.Service<AccessTokenRepo, AccessTokenRepoService>()(
  "@sealant/db/repositories/access-tokens/AccessTokenRepo",
) {}
