/**
 * Waiting on a run: read it, and read again when its `run.status` event (or a `resync`) says it
 * changed, until it is completed, failed or cancelled. With no push channel, read every half second.
 */
import type { Run } from "@sealant/api-contracts";
import { Duration, Effect } from "effect";

import { done, observe, waitFor } from "../events/observe.js";
import type { Wakeups } from "../events/service.js";

export const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "cancelled",
]);

/** With no push channel, how often a wait reads the run. */
const WAIT_POLL = Duration.millis(500);

/** The run, read with `read`, once it is terminal. */
export const awaitRunSettled = <E, R>(
  wakeups: Wakeups,
  read: Effect.Effect<Run, E, R>,
): Effect.Effect<Run, E, R> =>
  observe(wakeups, read, (run) =>
    Effect.succeed(
      TERMINAL_RUN_STATUSES.has(run.status) ? done(run) : waitFor({ poll: WAIT_POLL }),
    ),
  );

/**
 * A read the SDK makes while it waits, in no trace: a wait that lasts as long as an agent does
 * never grows its caller's trace by a span per read.
 */
export const untraced = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.withTracerEnabled(effect, false);
