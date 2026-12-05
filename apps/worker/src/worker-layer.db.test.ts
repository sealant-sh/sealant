/**
 * The worker's real root, built against a migrated test database and closed again: every layer in
 * the graph is acquired, its consumers start and its sweeps fork, and closing the root's scope
 * releases all of it. Gated on SEALANT_TEST_DATABASE_URL (`pnpm verify db database` sets it).
 *
 * The root runs the worker's real sweeps (the stranded-run reaper among them) on the real clock, so
 * it gets a database of its own: on the shared one it would settle rows other test files planted.
 */
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { describe, expect, layer } from "@effect/vitest";
import { runMigrations } from "@sealant/db/migrate";
import { scopedSealantDB } from "@sealant/db/testing/handles";
import { ConfigProvider, Effect, Exit, Layer, Scope } from "effect";

import { WorkerMainLayer } from "./worker-layer.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const migrationsFolder = join(
  dirname(createRequire(import.meta.url).resolve("@sealant/db/migrate")),
  "..",
  "drizzle",
);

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
  const databaseName = `sealant_worker_root_${randomUUID().replaceAll("-", "")}`;
  const admin = new URL(DATABASE_URL ?? "postgresql://unused");
  const own = new URL(admin);
  own.pathname = `/${databaseName}`;
  const url = own.toString();

  /**
   * The suite's own database: created and migrated before its tests, dropped after them. The admin
   * handle is a scoped one, not a layer, so the root the test builds takes nothing of it.
   */
  const OwnDatabase = Layer.effectDiscard(
    Effect.gen(function* () {
      const adminDb = yield* scopedSealantDB(admin.toString());
      yield* Effect.acquireRelease(
        Effect.gen(function* () {
          yield* adminDb.execute(`CREATE DATABASE "${databaseName}"`);
          yield* Effect.promise(() =>
            runMigrations({ databaseUrl: url, migrationsFolder, log: () => {} }),
          );
        }),
        () =>
          adminDb
            .execute(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`)
            .pipe(Effect.orDie),
      );
    }),
  );

  layer(OwnDatabase, { excludeTestServices: true, timeout: "120 seconds" })((it) => {
    it.effect(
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
});
