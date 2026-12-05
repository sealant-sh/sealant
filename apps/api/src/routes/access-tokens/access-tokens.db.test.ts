/**
 * Revoking an access token finds it however many tokens its owner holds, and never another
 * owner's: against a real, migrated Postgres, gated on SEALANT_TEST_DATABASE_URL (rows go under
 * fresh owners, removed at the end).
 */
import { randomUUID } from "node:crypto";

import { AccessTokenNotFoundError } from "@sealant/api-contracts";
import {
  AccessTokenRepo,
  accessTokens,
  type DB,
  SealantDB,
  user,
  AccessTokenRepoLayer,
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { revokeAccessToken } from "./access-tokens.module.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

describe.skipIf(DATABASE_URL === undefined)("revoking an access token (Postgres)", () => {
  let db: DB;
  const owner = `user_tokens_${randomUUID()}`;
  const other = `user_tokens_${randomUUID()}`;

  beforeAll(async () => {
    db = await databases.open(DATABASE_URL ?? "");
    await Effect.runPromise(
      db
        .insert(user)
        .values([owner, other].map((id) => ({ id, name: "tokens", email: `${id}@example.test` }))),
    );
  });

  afterAll(async () => {
    // Generated ids only; their tokens go with them.
    await Effect.runPromise(
      db.execute(`DELETE FROM "user" WHERE "id" IN ('${owner}', '${other}')`),
    );
  });

  const run = <A, E>(effect: Effect.Effect<A, E, AccessTokenRepo>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          AccessTokenRepoLayer.layer.pipe(Layer.provide(Layer.succeed(SealantDB, db))),
        ),
      ),
    );

  it("revokes the owner's oldest token behind more than 200 newer ones, and not another owner's", async () => {
    // The oldest token first, then 250 newer ones, a second apart, in one statement: 251 inserts
    // one after another left a loaded machine no time for the claim.
    const ids = Array.from({ length: 251 }, () => `tok_${randomUUID()}`);
    const start = Date.now() - ids.length * 1000;
    await Effect.runPromise(
      db.insert(accessTokens).values(
        ids.map((id, index) => ({
          id,
          ownerUserId: owner,
          tokenHash: `hash_${id}`,
          scopes: ["session:read" as const],
          createdAt: new Date(start + index * 1000),
        })),
      ),
    );
    const oldest = ids[0] ?? "";
    expect(
      (await run(Effect.flatMap(AccessTokenRepo, (t) => t.listTokens(owner)))).map((t) => t.id),
    ).not.toContain(oldest);

    const refused = await run(
      Effect.flip(revokeAccessToken({ tokenId: oldest, ownerUserId: other })),
    );
    expect(refused).toBeInstanceOf(AccessTokenNotFoundError);

    const revoked = await run(revokeAccessToken({ tokenId: oldest, ownerUserId: owner }));
    expect(revoked.tokenId).toBe(oldest);
    const row = await run(Effect.flatMap(AccessTokenRepo, (tokens) => tokens.getTokenById(oldest)));
    expect(row?.revokedAt).toBeInstanceOf(Date);
  });
});
