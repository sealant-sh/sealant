/**
 * The run idempotency key against real Postgres: unique per owner (another owner may use the same
 * key), found by owner and key, and creates racing with one key make one run, every one of them
 * answering it. Gated on SEALANT_TEST_DATABASE_URL (a disposable, migrated database).
 */
import { randomUUID } from "node:crypto";

import {
  type DB,
  RunRepo,
  SealantDB,
  user,
  WorkspaceRepo,
  RunRepoLayer,
  WorkspaceRepoLayer,
} from "@sealant/db";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

describe.skipIf(DATABASE_URL === undefined)("run idempotency key (Postgres)", () => {
  let db: DB;
  const owner = `user_run_idem_${randomUUID()}`;
  const other = `user_run_idem_${randomUUID()}`;
  const workspaceOf = new Map<string, string>();

  const run = <A, E>(effect: Effect.Effect<A, E, RunRepo | WorkspaceRepo>) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(RunRepoLayer.layer, WorkspaceRepoLayer.layer).pipe(
            Layer.provide(Layer.succeed(SealantDB, db)),
          ),
        ),
      ),
    );

  beforeAll(async () => {
    db = await databases.open(DATABASE_URL ?? "");
    for (const id of [owner, other]) {
      await Effect.runPromise(
        db.insert(user).values({ id, name: "idem", email: `${id}@example.test` }),
      );
      const workspace = await run(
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
  });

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

  it("makes one run for racing creates with one key, and each answers it", async () => {
    const key = `key_${randomUUID()}`;
    const answers = await run(
      Effect.all(
        Array.from({ length: 5 }, () => createOnce(owner, key)),
        { concurrency: "unbounded" },
      ),
    );
    const ids = new Set(answers.map((answer) => answer.run.id));
    expect(ids.size).toBe(1);
    expect(answers.filter((answer) => !answer.replayed)).toHaveLength(1);

    const found = await run(
      Effect.gen(function* () {
        return yield* (yield* RunRepo).getRunByIdempotencyKey({
          ownerUserId: owner,
          idempotencyKey: key,
        });
      }),
    );
    expect(found?.id).toBe([...ids][0]);
  });

  it("keeps another owner's run with the same key its own", async () => {
    const key = `key_${randomUUID()}`;
    const mine = await run(createOnce(owner, key));
    const theirs = await run(createOnce(other, key));
    expect(theirs.replayed).toBe(false);
    expect(theirs.run.id).not.toBe(mine.run.id);
  });
});
