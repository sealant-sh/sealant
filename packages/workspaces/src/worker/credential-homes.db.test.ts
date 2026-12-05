/**
 * The per-home login record against a REAL Postgres (docs/connected-accounts-design.md §6c): two
 * writes into one home take turns, the second deciding on what the first left (a first write too,
 * before any row exists); a failed write changes nothing; a release deletes the row; and a refresh
 * push lists only the homes of ready instances with a placement of the account. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database with the migrations applied; it writes rows
 * under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/credential-homes.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  CredentialPlacementRepo,
  SealantDB,
  user,
  workspaceAttempts,
  type WorkspaceCredentialHome,
  WorkspaceCredentialHomeRepo,
  workspaceCredentialPlacements,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  CredentialPlacementRepoLayer,
  WorkspaceCredentialHomeRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { ConfigProvider, Deferred, Effect, Fiber, Layer, Redacted } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const hold = (person: string) =>
  ({ kind: "hold", onBehalfOfUserId: person, generation: `generation-${person}` }) as const;
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | WorkspaceCredentialHomeRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
    | CredentialPlacementRepo
  >,
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceCredentialHomeRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
        CredentialPlacementRepoLayer.layer,
      ),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("credential homes (Postgres)", () => {
  const userId = `user_homes_${randomUUID()}`;
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db.insert(user).values({ id: userId, name: "homes", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    const launch = (status: "ready" | "stopped") =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const runId = `run_homes_${randomUUID()}`;
        yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
        yield* run(
          Effect.gen(function* () {
            yield* (yield* WorkspaceRuntimeInstanceRepo).upsertRuntimeInstance({
              runId,
              status,
              adapter: "docker",
              resourceId: `container-${runId}`,
              launchCredentialInjections: [],
            });
          }),
        );
        return runId;
      });

    it.effect("serialises two first writes into one home: the second sees the first's person", () =>
      Effect.gen(function* () {
        const runId = yield* launch("ready");
        const home = "/run/mend/conv/ses_race";
        const seen = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceCredentialHomeRepo;
            const firstInside = yield* Deferred.make<void>();
            const letFirstFinish = yield* Deferred.make<void>();
            const first = yield* repo
              .withLockedHome({ runId, home }, () =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(firstInside, undefined);
                  yield* Deferred.await(letFirstFinish);
                  return { result: "first", outcome: hold("usr_alice") };
                }),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(firstInside);
            const observed: Array<WorkspaceCredentialHome | undefined> = [];
            const second = yield* repo
              .withLockedHome({ runId, home }, (held) =>
                Effect.sync(() => {
                  observed.push(held);
                  return { result: "second", outcome: { kind: "keep" as const } };
                }),
              )
              .pipe(Effect.forkChild);
            // The second waits on the first's lock while the first holds it.
            yield* Effect.sleep("200 millis");
            const whileFirstHeld = observed.length;
            yield* Deferred.succeed(letFirstFinish, undefined);
            yield* Fiber.join(first);
            yield* Fiber.join(second);
            return { whileFirstHeld, observed };
          }),
        );
        expect(seen.whileFirstHeld).toBe(0);
        expect(seen.observed).toHaveLength(1);
        expect(seen.observed[0]?.onBehalfOfUserId).toBe("usr_alice");
      }),
    );

    it.effect("answers busy, retryably, when another write holds the home past the wait", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const runId = yield* launch("ready");
        const home = "/home/m4busy000";
        // Fresh on purpose: `run` already built the repository with the production wait, and a
        // provide nested in it would reuse that instance instead of building one with this wait.
        const quick = Layer.fresh(
          WorkspaceCredentialHomeRepoLayer.layer.pipe(
            Layer.provide([
              Layer.succeed(SealantDB, db),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({ SEALANT_CREDENTIAL_HOME_LOCK_TIMEOUT_MS: 200 }),
              ),
            ]),
          ),
        );
        const outcome = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceCredentialHomeRepo;
            const inside = yield* Deferred.make<void>();
            const finish = yield* Deferred.make<void>();
            const holder = yield* repo
              .withLockedHome({ runId, home }, () =>
                Deferred.succeed(inside, undefined).pipe(
                  Effect.andThen(Deferred.await(finish)),
                  Effect.as({ result: undefined, outcome: { kind: "keep" as const } }),
                ),
              )
              .pipe(Effect.forkChild);
            yield* Deferred.await(inside);
            const waited = yield* Effect.gen(function* () {
              return yield* (yield* WorkspaceCredentialHomeRepo).withLockedHome(
                { runId, home },
                () => Effect.succeed({ result: "ran", outcome: { kind: "keep" as const } }),
              );
            }).pipe(Effect.provide(quick), Effect.flip);
            yield* Deferred.succeed(finish, undefined);
            yield* Fiber.join(holder);
            return waited;
          }),
        );
        expect(outcome).toMatchObject({ _tag: "WorkspaceCredentialHomeBusyError" });
      }),
    );

    it.effect("issues each write a fencing token above every earlier one", () =>
      Effect.gen(function* () {
        const runId = yield* launch("ready");
        const tokens = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceCredentialHomeRepo;
            const draw = (home: string) =>
              repo.withLockedHome({ runId, home }, (_held, nextFence) =>
                Effect.gen(function* () {
                  const first = yield* nextFence;
                  const second = yield* nextFence;
                  return { result: [first, second], outcome: { kind: "keep" as const } };
                }),
              );
            return [...(yield* draw("/home/a")), ...(yield* draw("/home/b"))].map(Number);
          }),
        );
        expect(tokens).toEqual([...tokens].toSorted((left, right) => left - right));
        expect(new Set(tokens).size).toBe(4);
      }),
    );

    it.effect("changes nothing when the write fails, and deletes the row on release", () =>
      Effect.gen(function* () {
        const runId = yield* launch("ready");
        const home = "/home/m4lice000";
        const rows = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceCredentialHomeRepo;
            yield* repo.withLockedHome({ runId, home }, () =>
              Effect.succeed({ result: undefined, outcome: hold("usr_alice") }),
            );
            const failed = yield* repo
              .withLockedHome({ runId, home }, () => Effect.fail("the executor did not answer"))
              .pipe(Effect.flip);
            const afterFailure = yield* repo.listByRunId(runId);
            yield* repo.withLockedHome({ runId, home }, () =>
              Effect.succeed({ result: undefined, outcome: { kind: "release" as const } }),
            );
            return { failed, afterFailure, afterRelease: yield* repo.listByRunId(runId) };
          }),
        );
        expect(rows.failed).toBe("the executor did not answer");
        expect(rows.afterFailure.map((row) => [row.onBehalfOfUserId, row.generation])).toEqual([
          ["usr_alice", "generation-usr_alice"],
        ]);
        expect(rows.afterRelease).toEqual([]);
      }),
    );

    it.effect(
      "lists for a push only the homes of ready instances with a ready placement of the account",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const ready = yield* launch("ready");
          const stopped = yield* launch("stopped");
          const account = `cacc_${randomUUID()}`;
          const place = (
            runId: string,
            home: string,
            accountId: string,
            state: "ready" | "removing",
          ) =>
            db.insert(workspaceCredentialPlacements).values({
              id: `cpl_${randomUUID()}`,
              runId,
              home,
              provider: "claude",
              accountId,
              revision: 1,
              path: `${home}/.claude/.credentials.json`,
              login: { kind: "subscription" },
              state,
            });
          const listed = yield* run(
            Effect.gen(function* () {
              const repo = yield* WorkspaceCredentialHomeRepo;
              for (const [runId, home, person] of [
                [ready, "/home/a", "usr_alice"],
                [ready, "/home/b", "usr_bob"],
                [ready, "/home/c", "usr_alice"],
                [stopped, "/home/a", "usr_alice"],
              ] as const)
                yield* repo.withLockedHome({ runId, home }, () =>
                  Effect.succeed({ result: undefined, outcome: hold(person) }),
                );
              yield* place(ready, "/home/a", account, "ready");
              yield* place(ready, "/home/b", `cacc_${randomUUID()}`, "ready");
              yield* place(ready, "/home/c", account, "removing");
              yield* place(stopped, "/home/a", account, "ready");
              return yield* (yield* CredentialPlacementRepo).homesHoldingSubscription(account);
            }),
          );
          expect(listed.map((target) => [target.home.runId, target.home.home])).toEqual([
            [ready, "/home/a"],
          ]);
        }),
    );
  });
});
