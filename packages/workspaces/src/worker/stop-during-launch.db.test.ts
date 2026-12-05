/**
 * A workspace stopped in its first seconds, against a REAL Postgres: the stop reads the run while
 * its launch is `pending` and has recorded no executor, and the launch records one right after.
 * The stop used to record the run `stopped`; every later launch write was then refused as if the
 * launch had been adopted, and the executor ran on with nothing on record and nothing to stop it.
 * Gated on SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner).
 */
import { randomUUID } from "node:crypto";

import { describe, expect, vi, layer } from "@effect/vitest";
import {
  SealantDB,
  user,
  workspaceAttempts,
  WorkspaceRuntimeInstanceRepo,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRuntimeLaunchRepoLayer,
  WorkspaceRuntimeRemainsRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { Effect, Layer, Redacted } from "effect";

import type { LaunchMaterialStager } from "../runtime/launch-material.js";
import { type PromiseStop, effectCalls } from "../runtime/runtime-adapter.fixture.js";
import type { RuntimeAdapter } from "../runtime/runtime-adapter.js";
import { fakeCaptureDaemon } from "./capture-daemon.fixture.js";
import { processWorkspaceStopEffect } from "./process-workspace-stop.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

/** A runtime that answers every stop; the launch's writes are made in the tests as it makes them. */
const runtime = () => {
  const stop = vi.fn<PromiseStop>(async (input) => ({
    adapter: "docker",
    resourceId: input.resourceId,
    outcome: "stopped",
  }));
  const adapter: RuntimeAdapter = {
    id: "docker",
    supports: () => ({ supported: true }),
    ...effectCalls({
      launch: async () => {
        throw new Error("not used");
      },
      stop,
      inspect: async () => ({ state: "running" }),
    }),
  };
  return { adapter, stop };
};

/** Records what a stop removes of the launch's staged material. */
const stager = () => {
  const removeAll = vi.fn<LaunchMaterialStager["removeAll"]>(async () => {});
  const staging: LaunchMaterialStager = {
    stage: async () => {
      throw new Error("not used");
    },
    removeSecretEnv: async () => {},
    removeAll,
  };
  return { staging, removeAll };
};
const repos = () =>
  Layer.mergeAll(
    WorkspaceRuntimeInstanceRepoLayer.layer,
    WorkspaceRuntimeLaunchRepoLayer.layer,
    WorkspaceRuntimeRemainsRepoLayer.layer,
    WorkspaceAttemptRepoLayer.layer,
    WorkspaceRepoLayer.layer,
    ConnectedAccountRepoLayer.layer,
    ConnectedAccountSyncRepoLayer.layer,
    ConnectedAccountBindingRepoLayer.layer,
  ).pipe(Layer.merge(fakeCaptureDaemon(["unreachable"]).layer));

describe.skipIf(DATABASE_URL === undefined)("a stop during a launch (Postgres)", () => {
  const userId = `user_stop_launch_${randomUUID()}`;
  const run = <A, E>(effect: Effect.Effect<A, E, Layer.Success<ReturnType<typeof repos>>>) =>
    effect.pipe(Effect.provide(repos()));
  const instances = <A, E>(
    use: (
      repo: typeof WorkspaceRuntimeInstanceRepo.Service,
    ) => Effect.Effect<A, E, Layer.Success<ReturnType<typeof repos>>>,
  ) => run(Effect.flatMap(WorkspaceRuntimeInstanceRepo, use));
  const Fixture = Layer.effectDiscard(
    Effect.gen(function* () {
      const db = yield* SealantDB;
      yield* db.insert(user).values({ id: userId, name: "stop", email: `${userId}@example.test` });
    }),
  ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "leaves the executor to the launch, which records it with the stop request, and the stop it hands over removes it",
      () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const runId = `run_stop_launch_${randomUUID()}`;
          const resourceId = `container-${runId}`;
          yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
          const { adapter, stop } = runtime();
          const { staging, removeAll } = stager();
          const stopRun = () =>
            run(
              processWorkspaceStopEffect({
                runId,
                stopReason: "user",
                runtimeAdapters: [adapter],
                launchMaterialStager: staging,
              }),
            );

          // The launch's first row, written before it asks the runtime for an executor.
          yield* instances((repo) =>
            repo.upsertRuntimeInstance({
              runId,
              status: "pending",
              adapter: "docker",
              sourceKind: "git",
              launchOwner: "worker-a",
              launchLeaseMs: 60_000,
            }),
          );

          // The person stops the workspace now: nothing of the launch is recorded stopped or removed.
          expect(yield* stopRun()).toBe("busy");
          expect(stop).not.toHaveBeenCalled();
          expect(removeAll).not.toHaveBeenCalled();
          expect(yield* instances((repo) => repo.getRuntimeInstanceByRunId(runId))).toMatchObject({
            status: "pending",
            stopReason: "user",
            launchOwner: "worker-a",
            resourceId: null,
          });

          // The runtime made the executor, and the launch records it (`onStarted`): the write lands,
          // and the row it reads back carries the stop request it hands over.
          const recorded = yield* instances((repo) =>
            repo.upsertRuntimeInstance({
              runId,
              status: "pending",
              fenceLaunchOwner: "worker-a",
              launchLeaseMs: 60_000,
              adapter: "docker",
              resourceId,
              reference: `sealant-${runId}`,
              sourceKind: "git",
            }),
          );
          expect(recorded).toMatchObject({ resourceId, stopReason: "user" });

          // The stop it hands over removes the executor and records the run stopped.
          expect(yield* stopRun()).toBe("stopped");
          expect(stop).toHaveBeenCalledWith(expect.objectContaining({ resourceId }));
          expect(yield* instances((repo) => repo.getRuntimeInstanceByRunId(runId))).toMatchObject({
            status: "stopped",
            stopReason: "user",
            resourceId,
          });
        }),
    );

    it.effect("stops an executor the launch recorded between the stop's two reads itself", () =>
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const runId = `run_stop_launch_${randomUUID()}`;
        const resourceId = `container-${runId}`;
        yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: userId });
        yield* instances((repo) =>
          repo.upsertRuntimeInstance({
            runId,
            status: "pending",
            adapter: "docker",
            sourceKind: "git",
            launchOwner: "worker-a",
            launchLeaseMs: 60_000,
          }),
        );
        const { adapter, stop } = runtime();

        // The launch records its executor while the stop records its request: the stop's first read
        // found none, its second finds it.
        const outcome = yield* run(
          Effect.gen(function* () {
            const repo = yield* WorkspaceRuntimeInstanceRepo;
            const raced: typeof WorkspaceRuntimeInstanceRepo.Service = {
              ...repo,
              markStopRequested: (input) =>
                repo
                  .upsertRuntimeInstance({
                    runId,
                    status: "pending",
                    fenceLaunchOwner: "worker-a",
                    launchLeaseMs: 60_000,
                    adapter: "docker",
                    resourceId,
                    reference: `sealant-${runId}`,
                    sourceKind: "git",
                  })
                  .pipe(Effect.andThen(repo.markStopRequested(input))),
            };
            return yield* processWorkspaceStopEffect({
              runId,
              stopReason: "user",
              runtimeAdapters: [adapter],
              launchMaterialStager: stager().staging,
            }).pipe(Effect.provideService(WorkspaceRuntimeInstanceRepo, raced));
          }),
        );

        expect(outcome).toBe("stopped");
        expect(stop).toHaveBeenCalledWith(expect.objectContaining({ resourceId }));
        expect(yield* instances((repo) => repo.getRuntimeInstanceByRunId(runId))).toMatchObject({
          status: "stopped",
          resourceId,
        });
      }),
    );
  });
});
