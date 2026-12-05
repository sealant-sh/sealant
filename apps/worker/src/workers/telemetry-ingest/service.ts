import { type WorkspaceRepoError, type WorkspaceRuntimeInstanceRepoError } from "@sealant/db";
import { type SealantTarget } from "@sealant/workspaces";
import { Context, Effect, Option } from "effect";

/** The interactive run a worker records: its id and the workspace whose runtime it runs on. */
export interface RecordedRun {
  readonly id: string;
  readonly workspaceId: string;
}

/** How this worker reaches the runtime a run runs on. */
export class RunTargets extends Context.Service<
  RunTargets,
  {
    /** The run's workspace's ready runtime, or none when it has none this worker can reach. */
    readonly resolve: (
      run: RecordedRun,
    ) => Effect.Effect<
      Option.Option<SealantTarget>,
      WorkspaceRepoError | WorkspaceRuntimeInstanceRepoError
    >;
  }
>()("@sealant/worker/workers/telemetry-ingest/RunTargets") {}
