/**
 * The build job reaper with a queue to hand jobs to: it fails a job whose attempts are exhausted
 * (with its run), hands every other recoverable job back to the build queue, and builds none of
 * them itself, so the builds running at once stay the consumers' prefetch. A queued job is the
 * reaper's only once its own delivery is overdue.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  ConnectedAccountRepo,
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRuntimeInstanceRepo,
  type ConnectedAccountRepoService,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
  type WorkspaceBuildJobRepoService,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  CredentialPlacementRepo,
  ResourceDomainRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceCredentialHomeRepo,
  WorkspaceEgressRepo,
  WorkspaceRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { buildJobRow } from "@sealant/db/testing/rows";
import { Effect, Layer } from "effect";
import { TestClock } from "effect/testing";

import type { RegistryClient } from "../registry/client.js";
import {
  EXHAUSTED_BUILD_JOB_ERROR_CODE,
  QUEUED_REDRIVE_AFTER_MS,
  reapStaleWorkspaceBuildJobsEffect,
} from "./reap-stale-workspace-build-jobs.js";

const NOW = Date.parse("2026-12-01T00:00:00.000Z");

describe("the build job reaper", () => {
  it.effect(
    "fails exhausted jobs with their runs and hands the rest to the queue, building none",
    () =>
      Effect.gen(function* () {
        const listed: Array<{ readonly queuedBefore?: Date }> = [];
        const failedRuns: string[] = [];
        const failures: string[] = [];
        const redriven: string[] = [];
        const serviceLayer = Layer.mergeAll(
          Layer.mergeAll(
            Layer.succeed(
              WorkspaceBuildJobRepo,
              fakeService<WorkspaceBuildJobRepoService>({
                listRecoverableJobs: (input) =>
                  Effect.sync(() => {
                    listed.push(input);
                    return [
                      buildJobRow({ id: "job_lapsed", status: "running" }),
                      buildJobRow({ id: "job_overdue", status: "queued" }),
                    ];
                  }),
              }),
            ),
            Layer.succeed(
              WorkspaceBuildJobStateRepo,
              fakeService<WorkspaceBuildJobStateRepoService>({
                failExhaustedJobs: (input) =>
                  Effect.sync(() => {
                    failures.push(input.errorCode);
                    return [
                      buildJobRow({
                        id: "job_crashing",
                        runId: "run_crashing",
                        attemptCount: 3,
                      }),
                    ];
                  }),
              }),
            ),
          ),
          Layer.succeed(
            WorkspaceAttemptRepo,
            fakeService<WorkspaceAttemptRepo["Service"]>({
              markAttemptFailed: (input) =>
                Effect.sync(() => {
                  failedRuns.push(input.id);
                  return null;
                }),
            }),
          ),
          // The build path's repositories, which a pass that only hands jobs on never reaches.
          Layer.mergeAll(
            Layer.succeed(
              WorkspaceRuntimeInstanceRepo,
              fakeService<
                WorkspaceRuntimeInstanceRepoService &
                  WorkspaceRuntimeLaunchRepoService &
                  WorkspaceRuntimeRemainsRepoService
              >({}),
            ),
            Layer.succeed(
              WorkspaceRuntimeLaunchRepo,
              fakeService<WorkspaceRuntimeLaunchRepoService>({}),
            ),
            Layer.succeed(
              WorkspaceRuntimeRemainsRepo,
              fakeService<WorkspaceRuntimeRemainsRepoService>({}),
            ),
          ),
          Layer.mergeAll(
            Layer.succeed(ConnectedAccountRepo, fakeService<ConnectedAccountRepoService>({})),
            Layer.succeed(
              ConnectedAccountSyncRepo,
              fakeService<ConnectedAccountSyncRepoService>({}),
            ),
            Layer.succeed(
              ConnectedAccountBindingRepo,
              fakeService<ConnectedAccountBindingRepoService>({}),
            ),
          ),
          Layer.succeed(GitHubInstallationRepo, fakeService({})),
          Layer.succeed(GitHubInstallationRepositoryCacheRepo, fakeService({})),
          Layer.mergeAll(
            Layer.succeed(WorkspaceRepo, fakeService({})),
            Layer.succeed(WorkspaceEgressRepo, fakeService({})),
            Layer.succeed(ResourceDomainRepo, fakeService({})),
            Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
            Layer.succeed(WorkspaceCredentialHomeRepo, fakeService({})),
            Layer.succeed(CredentialPlacementRepo, fakeService({})),
          ),
        );

        const sent = yield* TestClock.setTime(NOW)
          .pipe(
            Effect.andThen(
              reapStaleWorkspaceBuildJobsEffect({
                workerId: "worker-test",
                leaseDurationMs: 60_000,
                runtimes: [],
                defaultRuntimeAdapterId: "docker",
                registryClient: fakeService<RegistryClient>({}),
                redrive: (jobId) =>
                  Effect.sync(() => {
                    redriven.push(jobId);
                  }),
              }),
            ),
          )
          .pipe(Effect.provide(Layer.merge(serviceLayer, TestClock.layer())));

        expect(failures).toEqual([EXHAUSTED_BUILD_JOB_ERROR_CODE]);
        expect(failedRuns).toEqual(["run_crashing"]);
        expect(redriven).toEqual(["job_lapsed", "job_overdue"]);
        expect(sent).toBe(2);
        // A queued job is listed only once its own delivery is overdue.
        expect(listed[0]?.queuedBefore).toEqual(new Date(NOW - QUEUED_REDRIVE_AFTER_MS));
      }),
  );
});
