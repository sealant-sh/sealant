/**
 * The worker's real root, built against a migrated test database and closed again: every layer in
 * the graph is acquired, its consumers start and its sweeps fork, and closing the root's scope
 * releases all of it. Gated on SEALANT_TEST_DATABASE_URL (`pnpm verify db database` sets it).
 */
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect";

import { WorkerMainLayer } from "./worker-layer.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

/**
 * The worker's settings come from `process.env` (its schema reads the environment directly), so
 * the build test sets the few it needs for as long as it runs.
 */
const withWorkerEnv = (env: Record<string, string>) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const previous = Object.fromEntries(
        Object.keys(env).map((name) => [name, process.env[name]]),
      );
      Object.assign(process.env, env);
      return previous;
    }),
    (previous) =>
      Effect.sync(() => {
        for (const [name, value] of Object.entries(previous)) {
          if (value === undefined) delete process.env[name];
          else process.env[name] = value;
        }
      }),
  );

describe.skipIf(DATABASE_URL === undefined)("the worker's root layer", () => {
  const url = DATABASE_URL ?? "";

  it.live(
    "builds against the test database, then releases everything when its scope closes",
    () =>
      Effect.gen(function* () {
        yield* withWorkerEnv({ DATABASE_URL: url });
        // The root's own `Config` reads (the pool, the job queue, the cipher) come from here.
        const config = ConfigProvider.layer(ConfigProvider.fromUnknown({ DATABASE_URL: url }));

        const scope = yield* Scope.make();
        const built = yield* Layer.buildWithScope(
          WorkerMainLayer.pipe(Layer.provide(config)),
          scope,
        ).pipe(Effect.exit);
        expect(Exit.isSuccess(built)).toBe(true);

        // Shutdown finishes: no consumer, sweep or pool is left holding the scope open.
        const closed = yield* Scope.close(scope, Exit.void).pipe(
          Effect.timeout("60 seconds"),
          Effect.exit,
        );
        expect(Exit.isSuccess(closed)).toBe(true);
      }),
    120_000,
  );
});
