import type { WorkerEnv } from "@sealant/validators/env";

import { startTelemetryWorker } from "./telemetry.js";
import { startWorkspaceWorker } from "./workspaces.js";

// The telemetry worker is RUN-KEYED (the rework its old per-runtime-instance version was disabled
// pending): it records running INTERACTIVE runs — real `runs` rows, so the telemetry FKs hold — as
// their `run.status` events arrive, each on its own control connection under a lease. One-shot harness runs are still ingested inline by
// the run-exec worker (captureRun); the two paths dedup on (runtime_id, sequence) and agree on
// attribution via execution ids.
export const startWorkers = async (env: WorkerEnv) => {
  const workspaceWorker = await startWorkspaceWorker(env);
  // Boat runs are reached through the workspace worker's Boat control (hosted HTTPS, fresh
  // authority per connection); the recorder must use it too, or a Boat session never records.
  const telemetryWorker = await startTelemetryWorker(
    env,
    workspaceWorker.boatConnectMaterial === undefined
      ? {}
      : { boatConnectMaterial: workspaceWorker.boatConnectMaterial },
  );

  return {
    stop: async () => {
      await telemetryWorker.stop();
      await workspaceWorker.stop();
    },
  };
};
