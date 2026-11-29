import { describe, expect, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Scope } from "effect";

import { composeWorker } from "./worker-layer.js";

/** Each tier of the fake worker, as a tag the tier above yields, so the tiers depend as the real ones. */
class Pool extends Context.Service<Pool, true>()("@sealant/worker/test/Pool") {}
class Queue extends Context.Service<Queue, true>()("@sealant/worker/test/Queue") {}
class Repos extends Context.Service<Repos, true>()("@sealant/worker/test/Repos") {}
class Boat extends Context.Service<Boat, true>()("@sealant/worker/test/Boat") {}

const resource = <I, S>(
  events: Ref.Ref<ReadonlyArray<string>>,
  tag: Context.Key<I, S>,
  value: S,
  released: string,
) =>
  Layer.effect(
    tag,
    Effect.acquireRelease(Effect.succeed(value), () =>
      Ref.update(events, (all) => [...all, released]),
    ),
  );

/** A consumer whose release stops fetching, then waits for the delivery in hand, as `offWork` does. */
const consumer = (
  events: Ref.Ref<ReadonlyArray<string>>,
  name: string,
  inFlight: Deferred.Deferred<void>,
) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* Boat;
      yield* Queue;
      yield* Effect.acquireRelease(Effect.void, () =>
        Ref.update(events, (all) => [...all, `${name} stops fetching`]).pipe(
          Effect.andThen(Deferred.await(inFlight)),
          Effect.andThen(Ref.update(events, (all) => [...all, `${name} drained`])),
        ),
      );
    }),
  );

describe("the worker root", () => {
  it.effect(
    "stops every consumer fetching at once, then disposes Boat only once every handler drained, then closes the pool and queue",
    () =>
      Effect.gen(function* () {
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const lifecycle = yield* Deferred.make<void>();
        const build = yield* Deferred.make<void>();

        const root = composeWorker({
          workers: Layer.mergeAll(
            consumer(events, "lifecycle", lifecycle),
            consumer(events, "build", build),
          ),
          assembly: Layer.effect(
            Boat,
            Effect.flatMap(Repos, () =>
              Effect.acquireRelease(Effect.succeed(true as const), () =>
                Ref.update(events, (all) => [...all, "boat disposed"]),
              ),
            ),
          ),
          dataAccess: Layer.effect(Repos, Effect.as(Pool, true as const)),
          infrastructure: Layer.mergeAll(
            resource(events, Pool, true as const, "pool closed"),
            resource(events, Queue, true as const, "queue closed"),
          ),
          observability: Layer.effectDiscard(
            Effect.addFinalizer(() => Ref.update(events, (all) => [...all, "observers flushed"])),
          ),
        });

        const scope = yield* Scope.make();
        // A failed assertion must not leave the shutdown waiting on a handler forever.
        yield* Effect.addFinalizer(() =>
          Effect.all([Deferred.succeed(build, undefined), Deferred.succeed(lifecycle, undefined)]),
        );
        yield* Layer.buildWithScope(root, scope);

        // SIGTERM: the root's scope closes. A slow lifecycle stop drains last.
        const shutdown = yield* Effect.forkChild(Scope.close(scope, Exit.void));
        yield* Effect.yieldNow;
        // Siblings release in parallel: both stop fetching before either has drained.
        expect((yield* Ref.get(events)).toSorted()).toEqual([
          "build stops fetching",
          "lifecycle stops fetching",
        ]);

        yield* Deferred.succeed(build, undefined);
        yield* Effect.yieldNow;
        expect(yield* Ref.get(events)).not.toContain("boat disposed");

        yield* Deferred.succeed(lifecycle, undefined);
        yield* Fiber.join(shutdown);

        const order = yield* Ref.get(events);
        expect(order.slice(2, 4)).toEqual(["build drained", "lifecycle drained"]);
        expect(order[4]).toBe("boat disposed");
        // The pool and the queue close together, after Boat; the observers flush last.
        expect(order.slice(5, 7).toSorted()).toEqual(["pool closed", "queue closed"]);
        expect(order[7]).toBe("observers flushed");
      }),
  );
});
