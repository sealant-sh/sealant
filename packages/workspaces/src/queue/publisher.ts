import { JobQueue } from "@sealant/jobs";
import type { TraceCarrier } from "@sealant/observability";
import { Effect } from "effect";

import {
  parseWorkspaceBuildJobRequestedMessage,
  type WorkspaceBuildJobRequestedMessage,
} from "./messages.js";
import { workspaceBuildQueue } from "./topology.js";

/**
 * Publishes a validated workspace build request message to the job queue.
 */
export const publishWorkspaceBuildJobRequested = (
  input: WorkspaceBuildJobRequestedMessage,
  /** The sender's trace, which the build continues. */
  trace?: TraceCarrier,
) => {
  const message = parseWorkspaceBuildJobRequestedMessage(input);
  return Effect.flatMap(JobQueue, (jobs) =>
    jobs.publish({ queue: workspaceBuildQueue, message, trace }),
  );
};
