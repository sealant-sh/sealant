/**
 * A user's person binding against real Postgres (Mend ADR 0016): bound once, the same values again
 * answer as they did, another person for the same user is refused and nothing is overwritten, and a
 * person id or uid belongs to at most one user (unique indexes), so whoever binds first owns it.
 * Gated on SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomInt, randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import { SealantDB, user, UserRepo, UserRepoLayer, SealantDBLayer } from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const run = <A, E>(effect: Effect.Effect<A, E, UserRepo>) =>
  effect.pipe(Effect.provide(UserRepoLayer.layer));

describe.skipIf(DATABASE_URL === undefined)("person binding (Postgres)", () => {
  const alice = `user_person_${randomUUID()}`;
  const bob = `user_person_${randomUUID()}`;
  // Unique to this run: the indexes span every test that shares the database.
  const base = 40001 + randomInt(0, 9000);
  const ALICE = { personId: `acct_a_${randomUUID()}`, uid: base, home: "/home/malice0000" };
  const BOB = { personId: `acct_b_${randomUUID()}`, uid: base + 1, home: "/home/mbob000000" };
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      for (const id of [alice, bob]) {
        yield* db.insert(user).values({ id, name: "person", email: `${id}@example.test` });
      }
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const bind = (userId: string, person: typeof ALICE) =>
      run(Effect.flatMap(UserRepo, (users) => users.bindPerson(userId, person)));
    const read = (userId: string) =>
      run(Effect.flatMap(UserRepo, (users) => users.getPersonBinding(userId)));

    it.effect("binds once, answers the same values again, and never overwrites", () =>
      Effect.gen(function* () {
        expect(yield* bind(alice, ALICE)).toEqual({ kind: "bound", created: true });
        expect(yield* bind(alice, ALICE)).toEqual({ kind: "bound", created: false });
        expect(yield* bind(alice, { ...ALICE, home: "/home/other00000" })).toEqual({
          kind: "differs",
        });
        expect(yield* bind(alice, BOB)).toEqual({ kind: "differs" });
        expect(yield* read(alice)).toEqual(ALICE);
      }),
    );

    it.effect("gives a person id and a uid to one user only: Bob cannot take Alice's", () =>
      Effect.gen(function* () {
        expect(yield* bind(bob, { ...BOB, uid: ALICE.uid })).toEqual({ kind: "taken", by: "uid" });
        expect(yield* bind(bob, { ...BOB, personId: ALICE.personId })).toEqual({
          kind: "taken",
          by: "person-id",
        });
        expect(yield* read(bob)).toBeUndefined();
        expect(yield* bind(bob, BOB)).toEqual({ kind: "bound", created: true });
        expect(yield* read(alice)).toEqual(ALICE);
      }),
    );
  });
});
