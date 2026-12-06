/**
 * The worker's periodic passes, each a fiber of the layer scope that owns it.
 *
 * A pass repeats on `Schedule.spaced(every)`, which waits `every` after the previous pass FINISHED:
 * two passes of one sweep never overlap, so no sweep needs a "running" flag. A pass that fails is
 * reported and logged, so it reaches the exporters and Sentry, and the next one runs on time; an
 * interrupt is never swallowed, so closing the scope stops the sweep at its next yield.
 *
 * A pass is not wrapped in a span of its own: the passes name their own work (`Effect.fn`), and a
 * root span per tick would start a trace every few seconds for reads that found nothing to do.
 */
import { quietWhenIdle } from "@sealant/observability";
import { Cause, Duration, Effect, Schedule, Schema, type Scope } from "effect";

/** A Promise-hosted pass rejected: the rejection, kept for the log. */
export class SweepPassError extends Schema.TaggedError<SweepPassError>()("SweepPassError", {
  sweep: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * Lifts a Promise-hosted pass. The pass is handed the fiber's `AbortSignal`, so a pass that
 * honours it stops when its sweep is interrupted.
 */
export const fromPromise = <A>(
  sweep: string,
  pass: (signal: AbortSignal) => Promise<A>,
): Effect.Effect<A, SweepPassError> =>
  Effect.tryPromise({ try: pass, catch: (cause) => new SweepPassError({ sweep, cause }) });

/** Lifts a pass that is already an effect: its failure becomes the sweep's. */
export const fromEffect = <A, E, R = never>(
  sweep: string,
  pass: Effect.Effect<A, E, R>,
): Effect.Effect<A, SweepPassError, R> =>
  Effect.mapError(pass, (cause) => new SweepPassError({ sweep, cause }));

export interface SweepOptions {
  /** The pause between one pass finishing and the next starting. */
  readonly every: Duration.Input;
  /** How long after start the first pass runs; at once when omitted. */
  readonly firstAfter?: Duration.Input;
}

/**
 * One pass, observed: a failure or defect is reported (`Effect.withErrorReporting`) and logged at
 * error level under the sweep's name, then swallowed so the schedule goes on. This is the worker's
 * supervision boundary, the one place a defect in a pass is caught; the passes themselves recover
 * from typed failures only. A cause with an interruption in it passes through.
 */
export const observedPass = <A, E, R>(
  name: string,
  pass: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R> =>
  pass.pipe(
    Effect.withErrorReporting,
    Effect.asVoid,
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      (cause) => Effect.logError(`Worker sweep ${name} failed; the next pass tries again`, cause),
    ),
    // What is left carries an interruption: the sweep is being stopped.
    Effect.catch(() => Effect.interrupt),
    Effect.annotateLogs({ "sealant.sweep": name }),
  );

/** `pass` repeated for as long as the caller's scope lives, as described above. */
export const sweep = <A, E, R>(
  name: string,
  options: SweepOptions,
  pass: Effect.Effect<A, E, R>,
): Effect.Effect<void, never, R | Scope.Scope> =>
  observedPass(name, pass).pipe(
    quietWhenIdle,
    Effect.repeat(Schedule.spaced(options.every)),
    options.firstAfter === undefined ? (self) => self : Effect.delay(options.firstAfter),
    Effect.forkScoped,
    Effect.asVoid,
  );
