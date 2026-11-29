import { describe, expect, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Ref, Scope } from "effect";

import { composeWorker } from "./worker-layer.js";

/** Each tier of the fake worker, as a tag the tier above yields, so the tiers depend as the real ones. */
class Pool extends Context.Service<Pool, true>()("@sealant/worker/test/Pool") {}
class Queue extends Context.Service<Queue, true>()("@sealant/worker/test/Queue") {}
class Repos extends Context.Service<Repos, true>()("@sealant/worker/test/Repos") {}
class Boat extends Context.Service<Boat, true>()("@sealant/worker/test/Boat") {}
class Assembly extends Context.Service<Assembly, true>()("@sealant/worker/test/Assembly") {}

type Events = Ref.Ref<ReadonlyArray<string>>;
const record = (events: Events, event: string) => Ref.update(events, (all) => [...all, event]);

const resource = <I, S>(events: Events, tag: Context.Key<I, S>, value: S, released: string) =>
  Layer.effect(
    tag,
    Effect.acquireRelease(Effect.succeed(value), () => record(events, released)),
  );

/** A consumer whose release stops fetching, then waits for the delivery in hand, as `offWork` does. */
const consumer = (events: Events, name: string, inFlight: Deferred.Deferred<void>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* Assembly;
      yield* Queue;
      yield* Effect.acquireRelease(Effect.void, () =>
        record(events, `${name} stops fetching`).pipe(
          Effect.andThen(Deferred.await(inFlight)),
          Effect.andThen(record(events, `${name} drained`)),
        ),
      );
    }),
  );

/** A sweep forked in its layer's scope, as `sweep` does: interrupted when the layer goes. */
const sweep = (events: Events) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      yield* Assembly;
      yield* Effect.forkScoped(
        Effect.never.pipe(Effect.onInterrupt(() => record(events, "sweep interrupted"))),
      );
    }),
  );

describe("the worker root", () => {
  it.effect(
    "stops every consumer fetching and every sweep at once, releases the assembly once every handler drained, then Boat, then the pool and queue",
    () =>
      Effect.gen(function* () {
        const events = yield* Ref.make<ReadonlyArray<string>>([]);
        const lifecycle = yield* Deferred.make<void>();
        const build = yield* Deferred.make<void>();

        const root = composeWorker({
          workers: Layer.mergeAll(
            consumer(events, "lifecycle", lifecycle),
            consumer(events, "build", build),
            sweep(events),
          ),
          assembly: Layer.effect(
            Assembly,
            Effect.flatMap(Boat, () =>
              Effect.acquireRelease(Effect.succeed(true as const), () =>
                record(events, "assembly released"),
              ),
            ),
          ),
          boat: Layer.effect(
            Boat,
            Effect.flatMap(Repos, () =>
              Effect.acquireRelease(Effect.succeed(true as const), () =>
                record(events, "boat released"),
              ),
            ),
          ),
          dataAccess: Layer.effect(Repos, Effect.as(Pool, true as const)),
          infrastructure: Layer.mergeAll(
            resource(events, Pool, true as const, "pool closed"),
            resource(events, Queue, true as const, "queue closed"),
          ),
          observability: Layer.effectDiscard(
            Effect.addFinalizer(() => record(events, "observers flushed")),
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
        yield* Effect.repeat(Effect.yieldNow, { times: 10 });
        // Siblings release in parallel: both stop fetching, and the sweep is interrupted, before
        // either consumer has drained.
        expect((yield* Ref.get(events)).toSorted()).toEqual([
          "build stops fetching",
          "lifecycle stops fetching",
          "sweep interrupted",
        ]);

        yield* Deferred.succeed(build, undefined);
        yield* Effect.repeat(Effect.yieldNow, { times: 10 });
        // A handler still in flight keeps the assembly, and so Boat, which it reaches.
        expect(yield* Ref.get(events)).not.toContain("assembly released");
        expect(yield* Ref.get(events)).not.toContain("boat released");

        yield* Deferred.succeed(lifecycle, undefined);
        yield* Fiber.join(shutdown);

        const order = yield* Ref.get(events);
        expect(order.slice(3, 5)).toEqual(["build drained", "lifecycle drained"]);
        expect(order.slice(5, 7)).toEqual(["assembly released", "boat released"]);
        // The pool and the queue close together, after Boat; the observers flush last.
        expect(order.slice(7, 9).toSorted()).toEqual(["pool closed", "queue closed"]);
        expect(order[9]).toBe("observers flushed");
      }),
  );
});
