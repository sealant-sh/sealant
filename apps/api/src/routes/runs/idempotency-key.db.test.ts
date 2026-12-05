/**
 * The run idempotency key against real Postgres: unique per owner (another owner may use the same
 * key), found by owner and key, and creates racing with one key make one run, every one of them
 * answering it. Gated on SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  RunRepo,
  SealantDB,
  user,
  WorkspaceRepo,
  RunRepoLayer,
  WorkspaceRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const run = <A, E>(effect: Effect.Effect<A, E, RunRepo | WorkspaceRepo>) =>
  effect.pipe(Effect.provide(Layer.mergeAll(RunRepoLayer.layer, WorkspaceRepoLayer.layer)));

describe.skipIf(DATABASE_URL === undefined)("run idempotency key (Postgres)", () => {
  const owner = `user_run_idem_${randomUUID()}`;
  const other = `user_run_idem_${randomUUID()}`;
  const workspaceOf = new Map<string, string>();
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      for (const id of [owner, other]) {
        yield* db.insert(user).values({ id, name: "idem", email: `${id}@example.test` });
        const workspace = yield* run(
          Effect.gen(function* () {
            return yield* (yield* WorkspaceRepo).createWorkspace({
              id: `ws_${randomUUID()}`,
              name: "idem",
              ownerUserId: id,
            });
          }),
        );
        workspaceOf.set(id, workspace.id);
      }
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const createOnce = (ownerUserId: string, idempotencyKey: string) =>
      Effect.gen(function* () {
        return yield* (yield* RunRepo).createRunOnce({
          id: `run_${randomUUID()}`,
          workspaceId: workspaceOf.get(ownerUserId) ?? "",
          ownerUserId,
          harnessId: "opencode",
          idempotencyKey,
        });
      });

    it.effect("makes one run for racing creates with one key, and each answers it", () =>
      Effect.gen(function* () {
        const key = `key_${randomUUID()}`;
        const answers = yield* run(
          Effect.all(
            Array.from({ length: 5 }, () => createOnce(owner, key)),
            { concurrency: "unbounded" },
          ),
        );
        const ids = new Set(answers.map((answer) => answer.run.id));
        expect(ids.size).toBe(1);
        expect(answers.filter((answer) => !answer.replayed)).toHaveLength(1);

        const found = yield* run(
          Effect.gen(function* () {
            return yield* (yield* RunRepo).getRunByIdempotencyKey({
              ownerUserId: owner,
              idempotencyKey: key,
            });
          }),
        );
        expect(found?.id).toBe([...ids][0]);
      }),
    );

    it.effect("keeps another owner's run with the same key its own", () =>
      Effect.gen(function* () {
        const key = `key_${randomUUID()}`;
        const mine = yield* run(createOnce(owner, key));
        const theirs = yield* run(createOnce(other, key));
        expect(theirs.replayed).toBe(false);
        expect(theirs.run.id).not.toBe(mine.run.id);
      }),
    );
  });
});
