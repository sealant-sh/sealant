import { Effect, Layer } from "effect";
import { consumeJobQueueJson } from "../consumer.js";
import { publishJobQueueJson } from "../publisher.js";
import { closeJobQueueSingleton, getJobQueueSingleton } from "../singleton.js";
import { JobQueueConnectionConfig, type JobQueueService, JobQueueServiceTag } from "./service.js";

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

export const make: Effect.Effect<JobQueueServiceTag["Service"], never, JobQueueConnectionConfig> =
  Effect.map(JobQueueConnectionConfig, (config) => makeJobQueueService(config.databaseUrl));

export const layer: Layer.Layer<JobQueueServiceTag, never, JobQueueConnectionConfig> = Layer.effect(
  JobQueueServiceTag,
  make,
);

/** `layer` over one database URL the caller already holds. */
export const layerFromUrl: (databaseUrl: string) => Layer.Layer<JobQueueServiceTag> = (
  databaseUrl,
) =>
  layer.pipe(Layer.provide(Layer.succeed(JobQueueConnectionConfig, { databaseUrl })));

/**
 * Materializes a synchronous service handle for imperative call sites.
 */
export const createJobQueueService = (databaseUrl: string): JobQueueService =>
  makeJobQueueService(databaseUrl);
