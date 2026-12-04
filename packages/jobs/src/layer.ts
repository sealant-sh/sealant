import { Config, Context, Effect, Layer, Redacted, Schedule, Schema, type Scope } from "effect";

import type { JobQueueConsumer } from "./consumer.js";
import { leaseJobQueue, type JobQueueSingleton } from "./singleton.js";

export class JobQueueStartError extends Schema.TaggedError<JobQueueStartError>()(
  "JobQueueStartError",
  { cause: Schema.Defect() },
) {}

export class JobQueueConsumerStartError extends Schema.TaggedError<JobQueueConsumerStartError>()(
  "JobQueueConsumerStartError",
  { queue: Schema.String, cause: Schema.Defect() },
) {}

/**
 * The process's started pg-boss, owned by a layer scope: started when the layer is built and
 * stopped (gracefully, in-flight handlers first) when the scope closes. Yielding it is how a
 * consumer or a sweep says it needs the queue running; the consumers below are released before it.
 */
export class JobQueue extends Context.Service<JobQueue, JobQueueSingleton>()(
  "@sealant/jobs/layer/JobQueue",
) {}

export interface JobQueueOptions {
  readonly databaseUrl: Redacted.Redacted;
}

/**
 * A database that is not up yet (the worker boots beside it) is waited for: the start is retried
 * with a capped, jittered backoff, each failed attempt logged. Configuration is not retried.
 */
const startRetry = Schedule.min([
  Schedule.exponential("1 second"),
  Schedule.spaced("30 seconds"),
]).pipe(
  Schedule.jittered,
  Schedule.setInputType<JobQueueStartError>(),
  Schedule.tap(({ input, attempt }) =>
    Effect.logWarning("Job queue did not start; retrying", input.cause).pipe(
      Effect.annotateLogs({ attempt }),
    ),
  ),
);

/** pg-boss's own graceful stop waits up to 30 s for handlers; this bounds the release past it. */
const STOP_BOUND = "40 seconds";

// The retry wraps the whole acquisition, not the acquire inside it: an acquire is uninterruptible,
// and a sibling layer's failure (refused configuration) must be able to stop the waiting.
//
// The release gives back this scope's own lease on the handle it was given, never whatever handle
// the process holds by then: a second owner of the same database keeps its queue running.
const make = (
  options: JobQueueOptions,
): Effect.Effect<JobQueueSingleton, JobQueueStartError, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.tryPromise({
      try: () => leaseJobQueue(Redacted.value(options.databaseUrl)),
      catch: (cause) => new JobQueueStartError({ cause }),
    }),
    (lease) =>
      Effect.promise(() => lease.release()).pipe(
        Effect.timeout(STOP_BOUND),
        Effect.catchCause((cause) => Effect.logError("Job queue did not stop cleanly", cause)),
      ),
  ).pipe(
    Effect.map((lease) => lease.singleton),
    Effect.retry(startRetry),
  );

export const layer = (options: JobQueueOptions): Layer.Layer<JobQueue, JobQueueStartError> =>
  Layer.effect(JobQueue, make(options));

export const layerConfig = (
  config: Config.Wrap<JobQueueOptions>,
): Layer.Layer<JobQueue, Config.ConfigError | JobQueueStartError> =>
  Layer.effect(JobQueue, Effect.flatMap(Config.unwrap(config), make));

/**
 * How long a consumer's release waits for the delivery in hand. A handler stuck past this (a hung
 * runtime call) no longer holds the worker's shutdown until it is killed: the release goes on
 * without it, and the delivery is the queue's to expire and hand out again.
 */
export const CONSUMER_DRAIN_BOUND = "30 seconds";

/**
 * One queue consumer, owned by the caller's scope: started now, and on release told to stop
 * fetching and waited for while it finishes the delivery in hand (pg-boss `offWork({ wait })`), at
 * most {@link CONSUMER_DRAIN_BOUND}.
 *
 * Release each consumer in its own layer, merged beside the others (`Layer.mergeAll` releases
 * siblings in parallel), so every consumer stops fetching at once: cancelled one after another, the
 * later ones would keep taking deliveries while the first drains.
 */
export const consumeScoped = (
  queue: string,
  start: () => Promise<JobQueueConsumer>,
): Effect.Effect<void, JobQueueConsumerStartError, JobQueue | Scope.Scope> =>
  Effect.gen(function* () {
    yield* JobQueue;
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: start,
        catch: (cause) => new JobQueueConsumerStartError({ queue, cause }),
      }),
      (consumer) =>
        Effect.promise(() => consumer.cancel()).pipe(
          Effect.timeoutOrElse({
            duration: CONSUMER_DRAIN_BOUND,
            orElse: () =>
              Effect.logWarning(
                "Job consumer did not finish its delivery in time; stopping without it",
              ).pipe(Effect.annotateLogs({ queue, bound: CONSUMER_DRAIN_BOUND })),
          }),
          Effect.catchCause((cause) =>
            Effect.logError("Job consumer did not stop cleanly", cause).pipe(
              Effect.annotateLogs({ queue }),
            ),
          ),
        ),
    );
  });
