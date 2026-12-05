import type { TraceCarrier } from "@sealant/observability";
import { Context, type Effect, type Redacted, Schema, type Scope, type Tracer } from "effect";
import type { PgBoss } from "pg-boss";

import type { JobQueueDefinition } from "./topology.js";

/** pg-boss did not start: the database is unreachable, or its schema could not be installed. */
export class JobQueueStartError extends Schema.TaggedError<JobQueueStartError>()(
  "JobQueueStartError",
  { cause: Schema.Defect() },
) {}

/** A queue's consumer could not start (its database unreachable, its queue not created). */
export class JobQueueConsumerStartError extends Schema.TaggedError<JobQueueConsumerStartError>()(
  "JobQueueConsumerStartError",
  { queue: Schema.String, cause: Schema.Defect() },
) {}

/**
 * A message was not published, or a queue not created, on `queue`. `message` is what pg-boss or
 * the database said, which the API answers a failed enqueue with.
 */
export class JobQueuePublishError extends Schema.TaggedError<JobQueuePublishError>()(
  "JobQueuePublishError",
  { queue: Schema.String, message: Schema.String, cause: Schema.Defect() },
) {}

/** A statement against the queue's own tables failed. */
export class JobQueueSqlError extends Schema.TaggedError<JobQueueSqlError>()("JobQueueSqlError", {
  cause: Schema.Defect(),
}) {}

export interface JobQueueConsumerMessage<TMessage> {
  readonly message: TMessage;
  readonly jobId: string;
  /**
   * This delivery's `sealant.job.process` span: the parent of the handling's own spans
   * (`Effect.withParentSpan`), and itself a child of the sender's trace when the job carried one.
   */
  readonly span: Tracer.AnySpan;
}

export interface PublishJobInput {
  readonly queue: JobQueueDefinition;
  readonly message: object;
  /**
   * On a queue defined with `collapseWaiting`: the messages that stand for one another. While a
   * delivery with this key waits, another message with it is dropped.
   */
  readonly collapseKey?: string;
  /**
   * The sender's trace, so the delivery's handling continues it (`currentTraceCarrier` in
   * @sealant/observability). Omitted, the consumer starts a trace of its own.
   */
  readonly trace?: TraceCarrier | undefined;
}

export interface ConsumeJobsOptions<TMessage, R> {
  readonly queue: JobQueueDefinition;
  /** Deliveries handled at once by this process. Defaults to 1. */
  readonly concurrency?: number;
  readonly parseMessage: (input: unknown) => TMessage;
  /**
   * Delete each delivery's row as soon as it is taken, before it is parsed or handled, so its
   * data is not kept after pickup: for a payload that can carry secrets (a command's arguments).
   * Without the row there is no completed copy, no dead-letter copy and no expiry, so a delivery
   * whose worker dies mid-handling leaves no trace in the queue. A row a failed delete left behind
   * is the queue owner's to sweep.
   */
  readonly deleteOnPickup?: boolean;
  /**
   * Succeeding completes the delivery. Failing (or a payload that fails to parse) fails it, which
   * copies it to the dead-letter queue — there are no automatic retries.
   */
  readonly onMessage: (
    message: JobQueueConsumerMessage<TMessage>,
  ) => Effect.Effect<void, unknown, R>;
}

export interface JobQueueShape {
  /** Sends `input.message` to its queue, creating the queue first if this process has not. */
  readonly publish: (input: PublishJobInput) => Effect.Effect<void, JobQueuePublishError>;
  /**
   * Consumes `options.queue` for the caller's scope. Each delivery is handled as its own fiber on
   * the services of the fiber that started the consumer. On release the consumer stops fetching
   * and waits for the delivery in hand, at most `CONSUMER_DRAIN_BOUND`. A database that is not up
   * yet is waited for, each failed start logged.
   */
  readonly consume: <TMessage, R>(
    options: ConsumeJobsOptions<TMessage, R>,
  ) => Effect.Effect<void, JobQueueConsumerStartError, R | Scope.Scope>;
  /** Creates `queue` and its dead-letter queue when they do not exist yet. */
  readonly ensureQueue: (queue: JobQueueDefinition) => Effect.Effect<void, JobQueuePublishError>;
  /** One statement against the queue's own tables (schema {@link jobQueueSchemaName}). */
  readonly executeSql: (
    text: string,
    values: ReadonlyArray<unknown>,
  ) => Effect.Effect<ReadonlyArray<unknown>, JobQueueSqlError>;
  /** The started pg-boss, for a test that inspects the queue's rows. */
  readonly boss: Effect.Effect<PgBoss, JobQueueStartError>;
}

/**
 * The process's pg-boss over the control-plane database. It starts on first use, so a process
 * that never publishes opens nothing, and it is stopped (gracefully, in-flight handlers first)
 * when the layer that built it is released.
 */
export class JobQueue extends Context.Service<JobQueue, JobQueueShape>()(
  "@sealant/jobs/JobQueue",
) {}

export interface JobQueueOptions {
  readonly databaseUrl: Redacted.Redacted<string>;
}

/** The Postgres schema pg-boss installs its tables into (inside the control-plane database). */
export const jobQueueSchemaName = "pgboss";
