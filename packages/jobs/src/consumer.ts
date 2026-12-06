import { parentOf } from "@sealant/observability";
import { Cause, Effect, ErrorReporter, Exit, Schema } from "effect";
import type { JobWithMetadata, PgBoss } from "pg-boss";

import { toJobFailure } from "./failure.js";
import type { ConsumeJobsOptions } from "./service.js";
import { takeJobTrace } from "./trace.js";

/** A delivery's handler failed (or its message would not parse): `cause` is what it failed with. */
class JobHandlerError extends Schema.TaggedError<JobHandlerError>()("JobHandlerError", {
  cause: Schema.Defect(),
}) {}

/** Deleting a delivery at pickup failed; the delivery goes on and the row is left for the sweep. */
class JobPickupDeleteError extends Schema.TaggedError<JobPickupDeleteError>()(
  "JobPickupDeleteError",
  { queue: Schema.String, cause: Schema.Defect() },
) {}

/** The span name every delivery's handling runs under; the queue is an attribute. */
export const JOB_PROCESS_SPAN = "sealant.job.process";

/** Runs one delivery's handling on the services the consumer was started with. */
export type DeliveryRunner<R> = <A, E>(effect: Effect.Effect<A, E, R>) => Promise<Exit.Exit<A, E>>;

/**
 * Starts pg-boss's worker on `options.queue`; its callback is the host bridge, and it awaits each
 * delivery's fiber. Resolves with the worker's id, which `offWork` stops.
 */
export const startWorker = <TMessage, R>(
  boss: PgBoss,
  options: ConsumeJobsOptions<TMessage, R>,
  run: DeliveryRunner<R>,
): Promise<string> =>
  boss.work(
    options.queue.name,
    {
      batchSize: 1,
      localConcurrency: options.concurrency ?? 1,
      // NOTIFY wakes the worker immediately; polling is the backstop. pg-boss uses
      // `notifyPollingIntervalSeconds` (default 30 s) instead of `pollingIntervalSeconds` while
      // the listener is up, and it folds NOTIFYs that land before its next fetch into one
      // wake-up. A fetch takes one delivery, so the second of two deliveries sent together would
      // wait out that backstop. Both are 1 s, so a folded wake-up costs at most a second.
      pollingIntervalSeconds: 1,
      notifyPollingIntervalSeconds: 1,
      // Enqueue and start times, for the span's queue wait.
      includeMetadata: true,
    },
    async (jobs: JobWithMetadata<unknown>[]) => {
      for (const job of jobs) {
        const exit = await run(deliver(boss, options, job));
        if (Exit.isFailure(exit)) {
          const failure = Cause.squash(exit.cause);
          // pg-boss records what the handler failed with, not the wrapper that carried it here.
          throw toJobFailure(failure instanceof JobHandlerError ? failure.cause : failure);
        }
      }
    },
  );

/**
 * One delivery: taken off its row when the queue asks, its trace taken out of its data, parsed,
 * and handled inside one CONSUMER span. A failure is reported once, here, with that span, and fails
 * the delivery.
 */
const deliver = <TMessage, R>(
  boss: PgBoss,
  options: ConsumeJobsOptions<TMessage, R>,
  job: JobWithMetadata<unknown>,
): Effect.Effect<void, JobHandlerError, R> =>
  Effect.gen(function* () {
    const queue = options.queue.name;
    if (options.deleteOnPickup === true) {
      // pg-boss treats a job its handler deleted as done: completing or failing it afterwards
      // changes nothing, and nothing is copied to the dead-letter queue. A delete that fails (a
      // transient database error) must not fail the delivery, which would copy its data to the
      // dead-letter queue and leave the work undone: the work goes on, and the row is left for
      // the queue owner's sweep.
      yield* Effect.tryPromise({
        try: () => boss.deleteJob(queue, job.id),
        catch: (cause) => new JobPickupDeleteError({ queue, cause }),
      }).pipe(
        Effect.catch((error) =>
          Effect.logError("Could not delete a delivery at pickup; left for the sweep", error).pipe(
            Effect.annotateLogs({ queue, jobId: job.id }),
          ),
        ),
      );
    }
    const { message: data, trace } = takeJobTrace(job.data);
    const parent = trace === undefined ? undefined : parentOf(trace);
    yield* Effect.useSpan(
      JOB_PROCESS_SPAN,
      {
        kind: "consumer",
        ...(parent === undefined ? { root: true } : { parent }),
        attributes: {
          "messaging.system": "pg-boss",
          "messaging.destination.name": queue,
          "messaging.message.id": job.id,
          "sealant.job_id": job.id,
          "sealant.job.attempt": job.retryCount + 1,
          "sealant.job.queue_wait_ms": Math.max(
            0,
            job.startedOn.getTime() - Math.max(job.createdOn.getTime(), job.startAfter.getTime()),
          ),
        },
      },
      (span) =>
        Effect.try({
          try: () => options.parseMessage(data),
          catch: (cause) => new JobHandlerError({ cause }),
        }).pipe(
          Effect.tapError((error) =>
            Effect.logError("Rejecting a malformed delivery; dead-lettering", error.cause).pipe(
              Effect.annotateLogs({ queue, jobId: job.id }),
            ),
          ),
          Effect.flatMap((message) =>
            options
              .onMessage({ message, jobId: job.id, span })
              .pipe(Effect.mapError((cause) => new JobHandlerError({ cause }))),
          ),
          // Reported once, here, in the delivery's span: what the handler failed with, defects too.
          Effect.tapCause((cause) => {
            if (Cause.hasInterruptsOnly(cause)) return Effect.void;
            const failure = Cause.squash(cause);
            return ErrorReporter.report(
              Cause.die(failure instanceof JobHandlerError ? failure.cause : failure),
            );
          }),
        ),
    );
  });
