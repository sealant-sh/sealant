import { Effect, PubSub, Ref, type Scope, Semaphore, Stream } from "effect";

import type { ControlPlaneBusEvent, Interface } from "./service.js";

/** A slow subscriber loses the oldest events rather than slowing the others; it re-reads anyway. */
const BUFFER = 1024;

const SUBSCRIBED: ControlPlaneBusEvent = { type: "resync", reason: "subscribed" };
const LAGGED: ControlPlaneBusEvent = { type: "resync", reason: "lagged" };

/** An event as the buffer holds it: numbered from 1 in the order it was published. */
interface Numbered {
  readonly seq: number;
  readonly event: ControlPlaneBusEvent;
}

export interface Hub extends Interface {
  readonly publish: (event: ControlPlaneBusEvent) => Effect.Effect<void>;
  readonly subscribers: Effect.Effect<number>;
}

/**
 * The fan-out behind every bus: one sliding buffer per subscriber, shut down with the scope.
 * Events are numbered as they go in, so a subscriber that finds a number skipped knows its buffer
 * dropped events it was too slow to take, and hears `resync` `lagged` before the next one.
 */
export const makeHub: Effect.Effect<Hub, never, Scope.Scope> = Effect.gen(function* () {
  const pubsub = yield* Effect.acquireRelease(PubSub.sliding<Numbered>(BUFFER), PubSub.shutdown);
  const open = yield* Ref.make(0);
  const published = yield* Ref.make(0);
  // Numbering and publishing as one step, so the buffer holds events in the order of their number.
  const inOrder = yield* Semaphore.make(1);
  return {
    publish: (event) =>
      inOrder.withPermits(1)(
        Effect.flatMap(
          Ref.updateAndGet(published, (n) => n + 1),
          (seq) => Effect.asVoid(PubSub.publish(pubsub, { seq, event })),
        ),
      ),
    subscribers: Ref.get(open),
    subscribe: Effect.gen(function* () {
      // The number of the last event before this subscription, read with it: the first event it
      // takes is the next one unless its buffer already dropped some.
      const [subscription, before] = yield* inOrder.withPermits(1)(
        Effect.all([PubSub.subscribe(pubsub), Ref.get(published)]),
      );
      yield* Effect.acquireRelease(
        Ref.update(open, (n) => n + 1),
        () => Ref.update(open, (n) => n - 1),
      );
      const events = Stream.fromSubscription(subscription).pipe(
        Stream.mapAccum(
          () => before,
          (last, { seq, event }) => [seq, seq > last + 1 ? [LAGGED, event] : [event]] as const,
        ),
      );
      return Stream.concat(Stream.succeed(SUBSCRIBED), events);
    }),
  };
});
