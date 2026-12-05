/**
 * Where the host VM adapter keeps each executor's disks: the run's runtime row in Postgres
 * (`host_vm_data_disk_path`, `host_vm_base_image_digest`), which outlives the runner container a
 * `docker container prune` can take.
 */
import { WorkspaceRuntimeInstanceRepo, WorkspaceRuntimeRemainsRepo } from "@sealant/db";
import { Effect } from "effect";

import {
  HostVmDiskRecordError,
  type HostVmDiskRecords,
} from "../runtime/host-vm-runtime-adapter.js";

const recordFailure = (cause: { readonly message: string }) =>
  new HostVmDiskRecordError({ message: cause.message, cause });

/** The records over the runtime rows, on the repositories of the adapter's owner. */
export const databaseHostVmDiskRecords: Effect.Effect<
  HostVmDiskRecords,
  never,
  WorkspaceRuntimeInstanceRepo | WorkspaceRuntimeRemainsRepo
> = Effect.gen(function* () {
  const instances = yield* WorkspaceRuntimeInstanceRepo;
  const remains = yield* WorkspaceRuntimeRemainsRepo;
  return {
    record: (input) =>
      remains.recordHostVmDisk(input).pipe(Effect.asVoid, Effect.mapError(recordFailure)),
    load: (runId) =>
      instances.getRuntimeInstanceByRunId(runId).pipe(
        Effect.map((row) =>
          row?.hostVmDataDiskPath == null || row.hostVmBaseImageDigest == null
            ? undefined
            : {
                dataDiskPath: row.hostVmDataDiskPath,
                baseImageDigest: row.hostVmBaseImageDigest,
              },
        ),
        Effect.mapError(recordFailure),
      ),
  };
});
