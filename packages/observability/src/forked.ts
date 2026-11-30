/**
 * Effect 4 logs nothing when a forked fiber fails, so a fiber nobody joins dies without a word: a
 * dead loop looks like a quiet one. {@link logFailure} goes on such a fiber's effect, before the
 * fork.
 */
import { Cause, Effect } from "effect";

import { observeCause } from "./redaction.js";

/**
 * `self` with any failure or defect logged at error level under `message` as it leaves, the cause
 * observed first (credential-named values redacted, as {@link observeCause} does). The outcome is
 * unchanged, and an interruption passes quietly, so a clean shutdown stays quiet.
 */
export const logFailure =
  (message: string) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.tapCause(self, (cause) =>
      Cause.hasInterruptsOnly(cause) ? Effect.void : Effect.logError(message, observeCause(cause)),
    );
