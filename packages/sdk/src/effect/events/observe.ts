/**
 * The shape of every SDK wait: read the state, decide, and when it is not settled yet, wait for
 * the next wake-up (`Wakeups.next`: a pushed change, a `resync`, or the decision's own `poll` or
 * deadline) and read again. No wait sleeps on a fixed interval while changes are pushed.
 */
import { Effect } from "effect";

import type { WakeOptions, Wakeups } from "./service.js";

/** What a wait decided after one read: settled with a value, or read again on the next wake-up. */
export type Step<B> =
  | { readonly kind: "done"; readonly value: B }
  | { readonly kind: "wait"; readonly wake: WakeOptions };

export const done = <B>(value: B): Step<B> => ({ kind: "done", value });

export const waitFor = (wake: WakeOptions): Step<never> => ({ kind: "wait", wake });

/** Reads with `read` and decides with `step` until `step` is done. */
export const observe = <A, B, E, R, E2, R2>(
  wakeups: Wakeups,
  read: Effect.Effect<A, E, R>,
  step: (value: A) => Effect.Effect<Step<B>, E2, R2>,
): Effect.Effect<B, E | E2, R | R2> => {
  const loop: Effect.Effect<B, E | E2, R | R2> = Effect.flatMap(read, (value) =>
    Effect.flatMap(step(value), (decided) =>
      decided.kind === "done"
        ? Effect.succeed(decided.value)
        : Effect.andThen(
            wakeups.next(decided.wake),
            Effect.suspend(() => loop),
          ),
    ),
  );
  return loop;
};
