import { Context, type Redacted, Schema } from "effect";

import { JobQueueConsumerStartError } from "./consumer.js";
import type { JobQueueSingleton } from "./singleton.js";

export class JobQueueStartError extends Schema.TaggedError<JobQueueStartError>()(
  "JobQueueStartError",
  { cause: Schema.Defect() },
) {}

export { JobQueueConsumerStartError };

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
