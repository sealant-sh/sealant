import { and, desc, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../client/service.js";
import { accessTokens, type NewAccessToken } from "../../schema.js";
import {
  AccessTokenRepo,
  type AccessTokenRepoError,
  AccessTokenRepoInvariantError,
  accessTokenRepoOperationSchema,
  type AccessTokenRepoService,
  AccessTokenRepoUnexpectedError,
} from "./service.js";

type AccessTokenRepoOperation = typeof accessTokenRepoOperationSchema.Type;

const withRepoError = <A, E>(
  operation: AccessTokenRepoOperation,
  effect: Effect.Effect<A, E>,
): Effect.Effect<A, AccessTokenRepoError> => {
  return effect.pipe(
    Effect.mapError((cause) => {
      if (
        cause instanceof AccessTokenRepoInvariantError ||
        cause instanceof AccessTokenRepoUnexpectedError
      ) {
        return cause;
      }
      return new AccessTokenRepoUnexpectedError({
        operation,
        message: cause instanceof Error ? cause.message : `${operation} failed.`,
        cause,
      });
    }),
  );
};

export const make: Effect.Effect<AccessTokenRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    return {
      createToken: (input) =>
        withRepoError(
          "createToken",
          Effect.gen(function* () {
            const [token] = yield* db
              .insert(accessTokens)
              .values({
                id: input.id,
                ownerUserId: input.ownerUserId,
                tokenHash: input.tokenHash,
                scopes: input.scopes,
                ...(input.name === undefined ? {} : { name: input.name }),
                ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
                ...(input.expiresAt === undefined ? {} : { expiresAt: input.expiresAt }),
              } satisfies NewAccessToken)
              .returning();

            if (token === undefined) {
              return yield* new AccessTokenRepoInvariantError({
                operation: "createToken",
                message: "Failed to create access token.",
              });
            }
            return token;
          }),
        ),

      getTokenByHash: (tokenHash) =>
        withRepoError(
          "getTokenByHash",
          Effect.gen(function* () {
            const [token] = yield* db
              .select()
              .from(accessTokens)
              .where(eq(accessTokens.tokenHash, tokenHash))
              .limit(1);
            return token;
          }),
        ),

      getTokenById: (id) =>
        withRepoError(
          "getTokenById",
          Effect.gen(function* () {
            const [token] = yield* db
              .select()
              .from(accessTokens)
              .where(eq(accessTokens.id, id))
              .limit(1);
            return token;
          }),
        ),

      listTokens: (ownerUserId) =>
        withRepoError(
          "listTokens",
          Effect.gen(function* () {
            return yield* db
              .select()
              .from(accessTokens)
              .where(eq(accessTokens.ownerUserId, ownerUserId))
              .orderBy(desc(accessTokens.createdAt))
              .limit(200);
          }),
        ),

      revokeToken: (input) =>
        withRepoError(
          "revokeToken",
          Effect.gen(function* () {
            const [token] = yield* db
              .update(accessTokens)
              .set({ revokedAt: sql`coalesce(${accessTokens.revokedAt}, now())` })
              .where(
                and(eq(accessTokens.id, input.id), eq(accessTokens.ownerUserId, input.ownerUserId)),
              )
              .returning();
            return token ?? null;
          }),
        ),
    } satisfies AccessTokenRepoService;
  },
);

export const layer: Layer.Layer<AccessTokenRepo, never, SealantDB> = Layer.effect(
  AccessTokenRepo,
  make,
);
