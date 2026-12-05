/**
 * Where the host VM adapter keeps each executor's disks: the run's runtime row in Postgres
 * (`host_vm_data_disk_path`, `host_vm_base_image_digest`), which outlives the runner container a
 * `docker container prune` can take.
 */
import { WorkspaceRuntimeInstanceRepo, WorkspaceRuntimeRemainsRepo } from "@sealant/db";
import { Effect } from "effect";

import type { EffectRunner } from "../effect-runner.js";
import type { HostVmDiskRecords } from "../runtime/host-vm-runtime-adapter.js";

/**
 * The records over the runtime rows. `run` runs each read and write on the adapter's owner's
 * repositories and observers.
 */
export const databaseHostVmDiskRecords = (
  run: EffectRunner<WorkspaceRuntimeInstanceRepo | WorkspaceRuntimeRemainsRepo>,
): HostVmDiskRecords => ({
  record: (input) =>
    run(Effect.flatMap(WorkspaceRuntimeRemainsRepo, (repo) => repo.recordHostVmDisk(input))),
  load: (runId) =>
    run(
      Effect.flatMap(WorkspaceRuntimeInstanceRepo, (repo) =>
        repo.getRuntimeInstanceByRunId(runId),
      ).pipe(
        Effect.map((row) =>
          row?.hostVmDataDiskPath == null || row.hostVmBaseImageDigest == null
            ? undefined
            : {
                dataDiskPath: row.hostVmDataDiskPath,
                baseImageDigest: row.hostVmBaseImageDigest,
              },
        ),
      ),
    ),
});
