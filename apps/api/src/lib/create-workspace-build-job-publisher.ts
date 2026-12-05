import { JobQueue } from "@sealant/jobs";
import {
  publishWorkspaceBuildJobRequested,
  workspaceBuildJobRequestedMessageKind,
} from "@sealant/workspaces";
import { Effect } from "effect";

import type { WorkspaceBuildJobPublisher } from "./types.js";

/** Build requests published on the process's job queue. */
export const makeWorkspaceBuildJobPublisher: Effect.Effect<
  WorkspaceBuildJobPublisher,
  never,
  JobQueue
> = Effect.map(JobQueue, (jobs) => ({
  publishRequested: (input) =>
    publishWorkspaceBuildJobRequested(
      { kind: workspaceBuildJobRequestedMessageKind, jobId: input.jobId },
      input.trace,
    ).pipe(Effect.provideService(JobQueue, jobs)),
}));
