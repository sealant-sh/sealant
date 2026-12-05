import { Context, Effect } from "effect";

import {
  type ConsumeJobQueueJsonOptions,
  type JobQueueConsumer,
  type JobQueueConsumerStartError,
} from "../consumer.js";
import { type PublishJobQueueJsonInput } from "../publisher.js";
import { type JobQueueSingleton } from "../singleton.js";
import type { JobQueueDefinition } from "../topology.js";

/**
 * Connection configuration injected into the job queue service layer. The queue lives in the
 * control-plane database, so this is the same URL the repositories use.
 */
export class JobQueueConnectionConfig extends Context.Service<
  JobQueueConnectionConfig,
  {
    readonly databaseUrl: string;
  }
>()("@sealant/jobs/JobQueueConnectionConfig") {}

/**
 * Service contract for job queue operations used across publishers/consumers.
 */
export class JobQueueServiceTag extends Context.Service<
  JobQueueServiceTag,
  {
    readonly getSingleton: () => Promise<JobQueueSingleton>;
    readonly publishJson: (input: Omit<PublishJobQueueJsonInput, "databaseUrl">) => Promise<void>;
    readonly consumeJson: <TMessage, R>(
      options: Omit<ConsumeJobQueueJsonOptions<TMessage, R>, "databaseUrl">,
    ) => Effect.Effect<JobQueueConsumer, JobQueueConsumerStartError, R>;
    readonly ensureQueue: (queue: JobQueueDefinition) => Promise<void>;
    readonly close: () => Promise<void>;
  }
>()("@sealant/jobs/JobQueueService") {}

export type JobQueueService = Context.Service.Shape<typeof JobQueueServiceTag>;
