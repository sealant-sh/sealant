import { Effect, Stream } from "effect";

import type {
  SealantAttachedExit,
  SealantAttachedProcess,
  SealantError,
} from "./runtime/service.js";

/**
 * How an attached process ended, once its channel has: its output is read and dropped, which the
 * channel needs before it can end. For a command whose answer is its exit code alone.
 */
export const attachedExit = (
  process: SealantAttachedProcess,
): Effect.Effect<SealantAttachedExit, SealantError> =>
  process.output.pipe(Stream.runDrain, Effect.andThen(process.exit));

/**
 * How an attached process's end reads in a message: the exit code it answered with or, without
 * one, the signal that ended it or sealantd's reason, never as if it exited with a code.
 */
export const attachedExitEnded = (exit: SealantAttachedExit): string =>
  exit.exitCode !== undefined
    ? `exited with ${exit.exitCode}`
    : exit.signal !== undefined
      ? `was ended by signal ${exit.signal}`
      : `ended without an exit code${exit.error === undefined ? "" : ` (sealantd: ${exit.error})`}`;
