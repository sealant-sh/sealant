import { Effect, PubSub, Ref, type Scope, Stream } from "effect";

import type { ControlPlaneBusEvent, Interface } from "./service.js";

/** A slow subscriber loses the oldest events rather than slowing the others; it re-reads anyway. */
const BUFFER = 1024;

const SUBSCRIBED: ControlPlaneBusEvent = { type: "resync", reason: "subscribed" };

export interface Hub extends Interface {
  readonly publish: (event: ControlPlaneBusEvent) => Effect.Effect<void>;
  readonly subscribers: Effect.Effect<number>;
}

/** The fan-out behind every bus: one sliding buffer per subscriber, shut down with the scope. */
export const makeHub: Effect.Effect<Hub, never, Scope.Scope> = Effect.gen(function* () {
  const pubsub = yield* Effect.acquireRelease(
    PubSub.sliding<ControlPlaneBusEvent>(BUFFER),
    PubSub.shutdown,
  );
  const open = yield* Ref.make(0);
  return {
    publish: (event) => Effect.asVoid(PubSub.publish(pubsub, event)),
    subscribers: Ref.get(open),
    subscribe: Effect.gen(function* () {
      const subscription = yield* PubSub.subscribe(pubsub);
      yield* Effect.acquireRelease(
        Ref.update(open, (n) => n + 1),
        () => Ref.update(open, (n) => n - 1),
      );
      return Stream.concat(Stream.succeed(SUBSCRIBED), Stream.fromSubscription(subscription));
    }),
  };
});
