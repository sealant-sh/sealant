/**
 * The job queue layer owns the pg-boss it starts: nothing opens until the queue is first used, and
 * closing the layer's scope stops it. Against a real Postgres, gated on
 * SEALANT_JOBS_TEST_DATABASE_URL (`pnpm verify db database` sets it).
 */
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Redacted, Scope } from "effect";

import * as JobQueueLayer from "./layer.js";
import { JobQueue } from "./service.js";
import { JobQueueBoss, layerTestWith } from "./testing.js";
import { defineJobQueue } from "./topology.js";

const databaseUrl = process.env.SEALANT_JOBS_TEST_DATABASE_URL;

describe.skipIf(databaseUrl === undefined)("job queue ownership (pg-boss)", () => {
  const options = { databaseUrl: Redacted.make(databaseUrl ?? "") };

  it.live("stops the pg-boss it started when its layer is released", () =>
    Effect.gen(function* () {
      const queue = defineJobQueue(`test-ownership-${Date.now().toString(36)}`, {
        activeTimeoutSeconds: 60,
      });
      const scope = yield* Scope.make();
      const built = yield* Layer.buildWithScope(layerTestWith(options), scope);
      yield* Context.get(built, JobQueue).publish({ queue, message: { id: "one" } });
      const boss = yield* Context.get(built, JobQueueBoss);

      yield* Scope.close(scope, Exit.void);
      const refused = yield* Effect.exit(
        Effect.tryPromise(() => boss.send(queue.name, { id: "two" })),
      );
      expect(Exit.isFailure(refused)).toBe(true);
    }),
  );

  it.live("opens nothing for a layer that is released unused", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Layer.buildWithScope(
        JobQueueLayer.layer({ databaseUrl: Redacted.make("postgres://nobody@127.0.0.1:1/none") }),
        scope,
      );
      yield* Scope.close(scope, Exit.void);
    }),
  );
});
