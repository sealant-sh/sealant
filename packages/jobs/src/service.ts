import { Context, Effect, Layer } from "effect";

import {
  consumeJobQueueJson,
  type ConsumeJobQueueJsonOptions,
  type JobQueueConsumer,
  type JobQueueConsumerStartError,
} from "./consumer.js";
import { publishJobQueueJson, type PublishJobQueueJsonInput } from "./publisher.js";
import {
  closeJobQueueSingleton,
  getJobQueueSingleton,
  type JobQueueSingleton,
} from "./singleton.js";
import type { JobQueueDefinition } from "./topology.js";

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

/** The queue's operations over one database; nothing is opened until the first is called. */
const makeJobQueueService = (databaseUrl: string): JobQueueService => ({
  getSingleton: () => getJobQueueSingleton(databaseUrl),
  publishJson: (input) => publishJobQueueJson({ databaseUrl, ...input }),
  consumeJson: (options) => consumeJobQueueJson({ databaseUrl, ...options }),
  ensureQueue: async (queue) => {
    const singleton = await getJobQueueSingleton(databaseUrl);
    await singleton.ensureQueue(queue);
  },
  close: () => closeJobQueueSingleton(),
});

export const jobQueueServiceLiveLayer: Layer.Layer<
  JobQueueServiceTag,
  never,
  JobQueueConnectionConfig
> = Layer.effect(
  JobQueueServiceTag,
  Effect.map(JobQueueConnectionConfig, (config) => makeJobQueueService(config.databaseUrl)),
);

export const jobQueueServiceLayer = (databaseUrl: string): Layer.Layer<JobQueueServiceTag> => {
  const configLayer = Layer.succeed(JobQueueConnectionConfig, { databaseUrl });

  return jobQueueServiceLiveLayer.pipe(Layer.provide(configLayer));
};

/**
 * Materializes a synchronous service handle for imperative call sites.
 */
export const createJobQueueService = (databaseUrl: string): JobQueueService =>
  makeJobQueueService(databaseUrl);
