import type { JobQueuePublishError } from "@sealant/jobs";
import type { TraceCarrier } from "@sealant/observability";
import type { Effect } from "effect";

export interface WorkspaceBuildJobPublisher {
  /** `trace`: the request's trace, which the build continues (`currentTraceCarrier`). */
  readonly publishRequested: (input: {
    readonly jobId: string;
    readonly trace?: TraceCarrier | undefined;
  }) => Effect.Effect<void, JobQueuePublishError>;
}
