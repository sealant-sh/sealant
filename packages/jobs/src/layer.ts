import { captureServices, type Services } from "@sealant/observability";
import { Config, Effect, Layer, Redacted, Schedule, type Scope, Semaphore } from "effect";
import { PgBoss } from "pg-boss";

import { type DeliveryRunner, startWorker } from "./consumer.js";
import {
  type ConsumeJobsOptions,
  JobQueue,
  JobQueueConsumerStartError,
  type JobQueueOptions,
  JobQueuePublishError,
  jobQueueSchemaName,
  JobQueueSqlError,
  JobQueueStartError,
  type PublishJobInput,
} from "./service.js";
import type { JobQueueDefinition } from "./topology.js";
import { withJobTrace } from "./trace.js";

/**
 * A consumer's start waits for a database that is not up yet (the worker boots beside it): the
 * start is retried with a capped, jittered backoff, each failed attempt logged.
 */
const startRetry = (queue: string) =>
  Schedule.min([Schedule.exponential("1 second"), Schedule.spaced("30 seconds")]).pipe(
    Schedule.jittered,
    Schedule.setInputType<JobQueueStartError>(),
    Schedule.tap(({ input, attempt }) =>
      Effect.logWarning("Job queue did not start; retrying", input.cause).pipe(
        Effect.annotateLogs({ queue, attempt }),
      ),
    ),
  );

const publishError = (queue: string, cause: unknown): JobQueuePublishError =>
  new JobQueuePublishError({
    queue,
    message:
      cause instanceof JobQueueStartError && cause.cause instanceof Error
        ? cause.cause.message
        : cause instanceof Error
          ? cause.message
          : `Could not publish to ${queue}.`,
    cause,
  });

/** pg-boss's own graceful stop waits up to 30 s for handlers; this bounds the release past it. */
const STOP_BOUND = "40 seconds";

/**
 * How long a consumer's release waits for the delivery in hand. A handler stuck past this (a hung
 * runtime call) no longer holds the worker's shutdown until it is killed: the release goes on
 * without it, and the delivery is the queue's to expire and hand out again.
 */
export const CONSUMER_DRAIN_BOUND = "30 seconds";

/**
 * A consumer's release: told to stop fetching and waited for while it finishes the delivery in
 * hand (pg-boss `offWork({ wait })`), at most {@link CONSUMER_DRAIN_BOUND}. Never fails.
 */
export const releaseConsumer = (queue: string, offWork: () => Promise<void>): Effect.Effect<void> =>
  Effect.promise(offWork).pipe(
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
  );

/** How long the stop of a pg-boss that failed to start may take; it has no handlers to wait for. */
const FAILED_START_STOP_BOUND = "10 seconds";

/** The part of pg-boss a start and its cleanup use, so a test can stand in for it. */
export interface StartableBoss {
  readonly start: () => Promise<unknown>;
  readonly stop: (options: {
    readonly graceful: boolean;
    readonly close: boolean;
  }) => Promise<void>;
}

/**
 * Starts `boss`, and stops it again if the start fails. pg-boss opens its pool and starts timers
 * one subsystem at a time, and a start that fails part-way leaves those running until `stop()`.
 * Without the stop, every retried start would leak another pool. A stop that fails is logged; the
 * caller still gets the start's own error.
 */
export const startOrStop = <B extends StartableBoss>(
  boss: B,
): Effect.Effect<B, JobQueueStartError> =>
  Effect.tryPromise({
    try: () => boss.start(),
    catch: (cause) => new JobQueueStartError({ cause }),
  }).pipe(
    Effect.as(boss),
    Effect.onError(() =>
      Effect.tryPromise(() => boss.stop({ graceful: false, close: true })).pipe(
        Effect.timeout(FAILED_START_STOP_BOUND),
        Effect.catchCause((cause) =>
          Effect.logError("A job queue that failed to start did not stop cleanly", cause),
        ),
      ),
    ),
  );

/** A started pg-boss over `databaseUrl`, its errors and warnings logged through `report`. */
const startBoss = (
  databaseUrl: string,
  report: (log: Effect.Effect<void>) => void,
): Effect.Effect<PgBoss, JobQueueStartError> =>
  Effect.try({
    try: () => {
      const boss = new PgBoss({
        connectionString: databaseUrl,
        schema: jobQueueSchemaName,
        application_name: "sealant-jobs",
        // Publish-only processes never fetch; consumers fetch one delivery per worker slot. Two
        // connections (one for commands, one pinned to LISTEN) cover the idle case; the pool
        // grows under load and shrinks again.
        max: 4,
        // Workers wake on NOTIFY the moment a job is created; polling stays the correctness floor.
        useListenNotify: true,
      });
      boss.on("error", (error) => report(Effect.logError("pg-boss error", error)));
      boss.on("warning", (warning) => report(Effect.logWarning("pg-boss warning", warning)));
      return boss;
    },
    catch: (cause) => new JobQueueStartError({ cause }),
  }).pipe(Effect.flatMap(startOrStop));

/** What {@link makeWithBoss} builds: the queue, and the pg-boss it starts on first use. */
export interface JobQueueWithBoss {
  readonly queue: JobQueue["Service"];
  readonly boss: Effect.Effect<PgBoss, JobQueueStartError>;
}

/**
 * The queue with its pg-boss handle. {@link make} hands out the queue alone; the handle is for
 * `@sealant/jobs/testing`, whose tests inspect and seed the queue's rows through pg-boss.
 */
export const makeWithBoss = (
  options: JobQueueOptions,
): Effect.Effect<JobQueueWithBoss, never, Scope.Scope> =>
  Effect.gen(function* () {
    // pg-boss's event emitter is a host callback: its logs run on this layer's services, without
    // the scope and span of the fiber that built it.
    const services = yield* captureServices<never>();
    const report = (log: Effect.Effect<void>) => {
      Effect.runForkWith(services)(log);
    };
    const starting = yield* Semaphore.make(1);
    let started: PgBoss | undefined;
    const ensured = new Set<string>();

    yield* Effect.addFinalizer(() => {
      const boss = started;
      if (boss === undefined) return Effect.void;
      // Graceful: in-flight handlers finish (bounded) before the pool closes.
      return Effect.promise(() => boss.stop({ graceful: true, close: true, timeout: 30_000 })).pipe(
        Effect.timeout(STOP_BOUND),
        Effect.catchCause((cause) => Effect.logError("Job queue did not stop cleanly", cause)),
      );
    });

    // One start at a time; a failed start is forgotten, so the next call tries again. The start
    // itself is uninterruptible: a pg-boss that started must be recorded for the finalizer.
    const boss: Effect.Effect<PgBoss, JobQueueStartError> = starting.withPermits(1)(
      Effect.suspend(() =>
        started === undefined
          ? Effect.uninterruptible(
              startBoss(Redacted.value(options.databaseUrl), report).pipe(
                Effect.tap((value) =>
                  Effect.sync(() => {
                    started = value;
                  }),
                ),
              ),
            )
          : Effect.succeed(started),
      ),
    );

    const ensureOn = <E>(
      handle: PgBoss,
      queue: JobQueueDefinition,
      failed: (cause: unknown) => E,
    ): Effect.Effect<void, E> =>
      ensured.has(queue.name)
        ? Effect.void
        : Effect.tryPromise({
            try: async () => {
              // The dead-letter queue must exist before a queue can reference it. No retries: a
              // failed delivery lands in the DLQ on the first failure. Failed copies are kept for a
              // week for inspection.
              await handle.createQueue(queue.deadLetterQueueName, {
                retryLimit: 0,
                deleteAfterSeconds: 7 * 24 * 60 * 60,
              });
              await handle.createQueue(queue.name, {
                retryLimit: 0,
                expireInSeconds: queue.activeTimeoutSeconds,
                deadLetter: queue.deadLetterQueueName,
                notify: true,
                ...(queue.collapseWaiting ? { policy: "short" } : {}),
                // Completed deliveries carry no data anyone reads back. pg-boss deletes those older
                // than this at its maintenance, once a day by default: about 25 h after completion.
                deleteAfterSeconds: 60 * 60,
              });
              ensured.add(queue.name);
            },
            catch: failed,
          });

    const ensureQueue = (queue: JobQueueDefinition) =>
      boss.pipe(
        Effect.mapError((cause) => publishError(queue.name, cause)),
        Effect.flatMap((handle) =>
          ensureOn(handle, queue, (cause) => publishError(queue.name, cause)),
        ),
        Effect.withSpan("sealant.job.ensure_queue"),
      );

    const publish = Effect.fn("sealant.job.publish")(function* (input: PublishJobInput) {
      const queue = input.queue.name;
      const failed = (cause: unknown) => publishError(queue, cause);
      const handle = yield* boss.pipe(Effect.mapError(failed));
      yield* ensureOn(handle, input.queue, failed);
      // pg-boss answers `null` for a message it dropped as a duplicate: that is the collapse.
      yield* Effect.tryPromise({
        try: () =>
          handle.send(
            queue,
            withJobTrace(input.message, input.trace),
            input.collapseKey === undefined ? {} : { singletonKey: input.collapseKey },
          ),
        catch: failed,
      });
    });

    const consume = <TMessage, R>(
      consumeOptions: ConsumeJobsOptions<TMessage, R>,
    ): Effect.Effect<void, JobQueueConsumerStartError, R | Scope.Scope> =>
      Effect.gen(function* () {
        const queue = consumeOptions.queue.name;
        const failed = (cause: unknown) => new JobQueueConsumerStartError({ queue, cause });
        // pg-boss's callback is the host bridge: each delivery runs on the starter's services,
        // without its scope, span, memo map or log context, in a scope of its own that closes
        // when the delivery ends.
        const runWith = Effect.runPromiseExitWith(yield* captureServices<R>());
        const run: DeliveryRunner<R> = <A, E>(delivery: Effect.Effect<A, E, R>) =>
          runWith(
            // SAFETY: `Services<R>` is `R` without Scope, ParentSpan and CurrentMemoMap. The
            // delivery gets its own Scope here, `deliver` runs the handler inside its own span
            // (which provides ParentSpan), and a layer built without a memo map makes one.
            // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- TypeScript cannot narrow a generic R by Exclude; the SAFETY note above holds for every R.
            Effect.scoped(delivery) as Effect.Effect<A, E, Services<R>>,
          );
        const handle = yield* boss.pipe(Effect.retry(startRetry(queue)), Effect.mapError(failed));
        yield* ensureOn(handle, consumeOptions.queue, failed);
        yield* Effect.acquireRelease(
          Effect.tryPromise({
            try: () => startWorker(handle, consumeOptions, run),
            catch: failed,
          }),
          (id) => releaseConsumer(queue, () => handle.offWork(queue, { id, wait: true })),
        );
      });

    const executeSql = Effect.fn("sealant.job.execute_sql")(function* (
      text: string,
      values: ReadonlyArray<unknown>,
    ) {
      const handle = yield* boss.pipe(Effect.mapError((cause) => new JobQueueSqlError({ cause })));
      const result = yield* Effect.tryPromise({
        try: () => handle.getDb().executeSql(text, [...values]),
        catch: (cause) => new JobQueueSqlError({ cause }),
      });
      const rows: ReadonlyArray<unknown> = result.rows;
      return rows;
    });

    return { queue: JobQueue.of({ publish, consume, ensureQueue, executeSql }), boss };
  });

export const make = (
  options: JobQueueOptions,
): Effect.Effect<JobQueue["Service"], never, Scope.Scope> =>
  Effect.map(makeWithBoss(options), ({ queue }) => queue);

/**
 * The queue over a database URL the caller already holds. Release each consumer in its own layer,
 * merged beside the others (`Layer.mergeAll` releases siblings in parallel), so every consumer
 * stops fetching at once: cancelled one after another, the later ones would keep taking
 * deliveries while the first drains.
 */
export const layer = (options: JobQueueOptions): Layer.Layer<JobQueue> =>
  Layer.effect(JobQueue, make(options));

export const layerConfig = (
  config: Config.Wrap<JobQueueOptions>,
): Layer.Layer<JobQueue, Config.ConfigError> =>
  Layer.effect(JobQueue, Effect.flatMap(Config.unwrap(config), make));
