/**
 * A lifecycle stop, bounded. A stop waits on the executor's capture queue (its drain budget) and
 * then on its removal; a daemon or runtime call that stalls past both would hold one of the
 * lifecycle consumer's slots until the queue's active window ran out and the stop was handed to
 * another worker on top of it. Past the bound the stop is given up here, as if this worker had
 * died mid-stop: its claim lapses and the reaper finishes it (the stop intent is durable).
 */
import { Duration, Effect, Option } from "effect";

/**
 * How long one lifecycle stop may take: the drain budget (10 minutes) and room for the removal
 * after it, inside the lifecycle queue's 15-minute active window.
 */
export const LIFECYCLE_STOP_BOUND = Duration.minutes(14);

/** `stop`, given up once `bound` passes: answers its outcome, or none when it overran. */
export const boundLifecycleStop = <A, E, R>(
  stop: Effect.Effect<A, E, R>,
  bound: Duration.Input = LIFECYCLE_STOP_BOUND,
): Effect.Effect<Option.Option<A>, E, R> =>
  stop.pipe(
    Effect.map(Option.some),
    Effect.timeoutOrElse({
      duration: bound,
      orElse: () =>
        Effect.logWarning(
          "Workspace stop overran its bound; given up here, the reaper finishes it",
        ).pipe(Effect.as(Option.none<A>())),
    }),
  );
