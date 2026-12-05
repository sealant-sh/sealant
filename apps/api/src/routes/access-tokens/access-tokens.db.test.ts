/**
 * Revoking an access token finds it however many tokens its owner holds, and never another
 * owner's: against a real, migrated Postgres, gated on SEALANT_TEST_DATABASE_URL (rows go under
 * fresh owners, removed at the end).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { AccessTokenNotFoundError } from "@sealant/api-contracts";
import {
  AccessTokenRepo,
  accessTokens,
  SealantDB,
  user,
  AccessTokenRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import { revokeAccessToken } from "./access-tokens.module.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const run = <A, E>(effect: Effect.Effect<A, E, AccessTokenRepo>) =>
  effect.pipe(Effect.provide(AccessTokenRepoLayer.layer));

describe.skipIf(DATABASE_URL === undefined)("revoking an access token (Postgres)", () => {
  const owner = `user_tokens_${randomUUID()}`;
  const other = `user_tokens_${randomUUID()}`;
  const Fixture = Layer.effectDiscard(
    Effect.acquireRelease(
      Effect.gen(function* () {
        const db = yield* SealantDB;
        yield* db
          .insert(user)
          .values(
            [owner, other].map((id) => ({ id, name: "tokens", email: `${id}@example.test` })),
          );
      }),
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          // Generated ids only; their tokens go with them.
          yield* db.execute(`DELETE FROM "user" WHERE "id" IN ('${owner}', '${other}')`);
        }).pipe(Effect.orDie),
    ),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "revokes the owner's oldest token behind more than 200 newer ones, and not another owner's",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          // The oldest token first, then 250 newer ones, a second apart, in one statement: 251 inserts
          // one after another left a loaded machine no time for the claim.
          const ids = Array.from({ length: 251 }, () => `tok_${randomUUID()}`);
          const start = Date.now() - ids.length * 1000;
          yield* db.insert(accessTokens).values(
            ids.map((id, index) => ({
              id,
              ownerUserId: owner,
              tokenHash: `hash_${id}`,
              scopes: ["session:read" as const],
              createdAt: new Date(start + index * 1000),
            })),
          );
          const oldest = ids[0] ?? "";
          expect(
            (yield* run(Effect.flatMap(AccessTokenRepo, (t) => t.listTokens(owner)))).map(
              (t) => t.id,
            ),
          ).not.toContain(oldest);

          const refused = yield* run(
            Effect.flip(revokeAccessToken({ tokenId: oldest, ownerUserId: other })),
          );
          expect(refused).toBeInstanceOf(AccessTokenNotFoundError);

          const revoked = yield* run(revokeAccessToken({ tokenId: oldest, ownerUserId: owner }));
          expect(revoked.tokenId).toBe(oldest);
          const row = yield* run(
            Effect.flatMap(AccessTokenRepo, (tokens) => tokens.getTokenById(oldest)),
          );
          expect(row?.revokedAt).toBeInstanceOf(Date);
        }),
    );
  });
});
