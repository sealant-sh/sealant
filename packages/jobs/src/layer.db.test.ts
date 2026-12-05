/**
 * Each job queue layer owns the handle it was given: closing one owner's scope never stops a queue
 * another owner still holds. Against a real Postgres, gated on SEALANT_JOBS_TEST_DATABASE_URL
 * (`pnpm verify db database` sets it).
 */
import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, Redacted, Scope } from "effect";

import * as JobQueueLayer from "./layer.js";
import { JobQueue } from "./service.js";
import { closeJobQueueSingleton } from "./singleton.js";
import { defineJobQueue } from "./topology.js";

const databaseUrl = process.env.SEALANT_JOBS_TEST_DATABASE_URL;

describe.skipIf(databaseUrl === undefined)("job queue ownership (pg-boss)", () => {
  const options = { databaseUrl: Redacted.make(databaseUrl ?? "") };

  /** Builds one owner's queue layer into a scope of its own. */
  const own = Effect.gen(function* () {
    const scope = yield* Scope.make();
    const context = yield* Layer.buildWithScope(JobQueueLayer.layer(options), scope);
    return { scope, queue: Context.get(context, JobQueue) };
  });

  it.live("closing one owner's scope leaves another owner's queue running", () =>
    Effect.gen(function* () {
      const queue = defineJobQueue(`test-ownership-${Date.now().toString(36)}`, {
        activeTimeoutSeconds: 60,
      });
      const first = yield* own;
      const second = yield* own;

      yield* Scope.close(first.scope, Exit.void);

      // The second owner can still create a queue and send to it.
      yield* Effect.promise(() => second.queue.ensureQueue(queue));
      const sent = yield* Effect.promise(() => second.queue.boss.send(queue.name, { id: "one" }));
      expect(sent).toBeTypeOf("string");

      // Once its last owner lets go, the handle is stopped and refuses work.
      yield* Scope.close(second.scope, Exit.void);
      const refused = yield* Effect.exit(
        Effect.tryPromise(() => second.queue.boss.send(queue.name, { id: "two" })),
      );
      expect(Exit.isFailure(refused)).toBe(true);
    }).pipe(Effect.ensuring(Effect.promise(() => closeJobQueueSingleton()))),
  );
});
