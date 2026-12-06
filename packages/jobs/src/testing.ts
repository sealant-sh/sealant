/**
 * The job queue for tests that inspect or seed the queue's rows through pg-boss itself. Production
 * code reaches the queue only through {@link JobQueue}.
 */
import { Context, Effect, Layer } from "effect";
import type { PgBoss } from "pg-boss";

import { makeWithBoss } from "./layer.js";
import { JobQueue, type JobQueueOptions, type JobQueueStartError } from "./service.js";

/** The pg-boss under the queue {@link layerTestWith} builds, started on first use. */
export class JobQueueBoss extends Context.Service<
  JobQueueBoss,
  Effect.Effect<PgBoss, JobQueueStartError>
>()("@sealant/jobs/testing/JobQueueBoss") {}

/** The queue over `options`, as `JobQueueLayer.layer` builds it, beside its pg-boss. */
export const layerTestWith = (options: JobQueueOptions): Layer.Layer<JobQueue | JobQueueBoss> =>
  Layer.effectContext(
    Effect.map(makeWithBoss(options), ({ queue, boss }) =>
      Context.make(JobQueue, queue).pipe(Context.add(JobQueueBoss, boss)),
    ),
  );
