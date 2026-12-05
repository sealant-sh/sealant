/**
 * An executor's control scope (SLNT-1332) against a REAL Postgres: the scope a create names is held
 * by its attempt for all time, so no two executors ever mount one directory, and the scope the
 * runtime mounted is on the run's row for every read. Gated on SEALANT_TEST_DATABASE_URL (a
 * disposable database with the migrations applied; it writes rows under fresh ids and leaves them).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/worker/control-scope.db.test.ts
 */
import { randomUUID } from "node:crypto";

import { describe, expect, layer } from "@effect/vitest";
import {
  SealantDB,
  user,
  WorkspaceAttemptRepo,
  WorkspaceControlScopeTakenError,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  WorkspaceAttemptRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted, Result } from "effect";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    | WorkspaceAttemptRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
  >,
) =>
  effect.pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceAttemptRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceRuntimeLaunchRepoLayer.layer,
        WorkspaceRuntimeRemainsRepoLayer.layer,
      ),
    ),
  );

describe.skipIf(DATABASE_URL === undefined)("executor control scopes (Postgres)", () => {
  const userId = `user_control_scope_${randomUUID()}`;
  const attempt = (controlScope?: string) =>
    Effect.flatMap(WorkspaceAttemptRepo, (attempts) =>
      attempts.createQueuedAttempt({
        id: `run_control_scope_${randomUUID()}`,
        ownerUserId: userId,
        ...(controlScope === undefined ? {} : { controlScope }),
      }),
    );
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db.insert(user).values({ id: userId, name: "scope", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect("lets no second executor take a scope another holds, and any number name none", () =>
      Effect.gen(function* () {
        const scope = `mend-${randomUUID()}`;
        const first = yield* run(attempt(scope));
        expect(first.controlScope).toBe(scope);

        const second = yield* run(Effect.result(attempt(scope)));
        expect(Result.isFailure(second)).toBe(true);
        if (Result.isFailure(second)) {
          expect(second.failure).toBeInstanceOf(WorkspaceControlScopeTakenError);
        }

        // Executors in their container name's scope record none on the attempt: never a conflict.
        yield* run(attempt());
        yield* run(attempt());
      }),
    );

    it.effect("keeps the scope the runtime mounted on the run's row", () =>
      Effect.gen(function* () {
        const created = yield* run(attempt());
        const row = yield* run(
          Effect.flatMap(WorkspaceRuntimeInstanceRepo, (instances) =>
            instances
              .upsertRuntimeInstance({
                runId: created.id,
                status: "ready",
                adapter: "docker",
                resourceId: "container-1",
                reference: "sealant-run-1",
                controlScope: "sealant-run-1",
              })
              .pipe(Effect.andThen(instances.getRuntimeInstanceByRunId(created.id))),
          ),
        );
        expect(row?.controlScope).toBe("sealant-run-1");
      }),
    );
  });
});
