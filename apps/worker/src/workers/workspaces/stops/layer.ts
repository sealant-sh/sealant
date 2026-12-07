import { randomUUID } from "node:crypto";

import type {
  ControlPlaneEventBus,
  ResourceDomainRepo,
  ResourceInstanceRepo,
  ResourceLinkRepo,
  ResourceNetworkRepo,
} from "@sealant/db";
import { servicesOf } from "@sealant/observability";
import {
  databaseCaptureDrainLedger,
  notifyingRetention,
  processWorkspaceStopEffect,
  type LaunchStopRequest,
  type RuntimeAdapterId,
} from "@sealant/workspaces";
import { Effect, FiberSet, Layer, Option, Queue, type Scope } from "effect";

import type { WorkerServices } from "../../../data-access.js";
import { WorkerCredentialCipher, WorkerSettings } from "../../../settings/service.js";
import type { BoatLaunching } from "../../boat/launching/service.js";
import type { BoatRunSweeps } from "../../boat/run-sweeps/service.js";
import { observedPass } from "../../sweep.js";
import * as WorkspaceRuntimesLayer from "../runtimes/layer.js";
import { WorkspaceRuntimes } from "../runtimes/service.js";
import {
  LIFECYCLE_STOP_DRAIN_BUDGET_MS,
  RETAINED_LAUNCH_DRAIN_BUDGET_MS,
  captureDrainSettingsFor,
  type WorkspaceAssemblyError,
} from "../shared.js";
import * as WorkspaceTargetsLayer from "../targets/layer.js";
import { WorkspaceTargets } from "../targets/service.js";
import { WorkspaceStops, type WorkspaceStopsService } from "./service.js";

export const make: Effect.Effect<
  WorkspaceStops["Service"],
  never,
  | WorkerSettings
  | WorkerCredentialCipher
  | WorkspaceRuntimes
  | WorkspaceTargets
  | WorkerServices
  | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
  const { runtimeAdapters, launchMaterialStager } = yield* WorkspaceRuntimes;
  const { drainTargetOptions } = yield* WorkspaceTargets;

  // Drain before stop (no loss of work product): one durable ledger (`workspace_capture_drains`)
  // shared by every path that can tear a capture-sourced runtime down (lifecycle stop, reapers,
  // exit reconciler, deadline sweep) in every worker process, so a drain spans ticks and workers
  // and never runs twice at once. The owner is this process: a restarted worker waits out its
  // predecessor's lease rather than share a drain with it. Every executor recorded retained asks
  // the recovery sweep for a pass at once: its first attempt follows its exit within seconds, while
  // the session that owns it still honours its capture token.
  // Bounded: the recovery consumer takes each at once, and its tick sweeps every retained executor
  // anyway, so a notification dropped past 1,024 waiting is picked up at the next tick.
  const retained = yield* Queue.dropping<string>(1024);
  const captureDrain = {
    ledger: notifyingRetention(
      yield* databaseCaptureDrainLedger({
        owner: `${env.WORKER_ID}:${String(process.pid)}:${randomUUID()}`,
        leaseMs: env.WORKSPACE_CAPTURE_DRAIN_LEASE_MS,
      }),
      (runId) => {
        Queue.offerUnsafe(retained, runId);
      },
    ),
    settings: captureDrainSettingsFor(env),
  };

  const stop: WorkspaceStopsService["stop"] = (options, drain, parentSpan) => {
    const program = processWorkspaceStopEffect({
      ...options,
      captureDrain: {
        ...captureDrain,
        budgetMs: drain.budgetMs,
        label: drain.label,
      },
    });
    return parentSpan === undefined
      ? program.pipe(
          Effect.withSpan("sealant.workspace.stop", {
            root: true,
            attributes: { "sealant.run_id": options.runId },
          }),
        )
      : Effect.withParentSpan(program, parentSpan);
  };
  const stopBase = {
    runtimeAdapters,
    ...(credentialCipher === undefined ? {} : { credentialCipher }),
    targetOptions: drainTargetOptions,
    ...(launchMaterialStager === undefined ? {} : { launchMaterialStager }),
  };

  // A Boat launch that failed after its VM was created is stopped at once, by the same stop the
  // retained-launch sweep would make on its next tick: a paid VM does not wait a minute for a
  // decision that needs none. Every other runtime keeps the sweep's tick. The stops run in this
  // scope, made after Boat's, so they are interrupted before the Boat runtimes go. The runner
  // forks on this graph's services but not on the layer build's scope, span or log annotations
  // (`servicesOf`): `FiberSet.runtime` captures the whole context of the fiber it runs on.
  const retainedStops = yield* FiberSet.make();
  const runRetainedStop = yield* FiberSet.runtime(retainedStops)<WorkerServices>().pipe(
    Effect.updateContext(servicesOf<WorkerServices>),
  );
  const onLaunchRetained = (runId: string, adapter: RuntimeAdapterId): void => {
    if (adapter !== "boat") return;
    runRetainedStop(
      observedPass(
        "retained_launch_stop",
        stop(
          { ...stopBase, runId, stopReason: "failed" },
          {
            budgetMs: RETAINED_LAUNCH_DRAIN_BUDGET_MS,
            label: "retained launch",
          },
        ),
      ),
    );
  };
  // A stop that arrived while a launch had recorded no executor yet is made the moment the launch
  // records one, on every runtime: the person asked for it, and the executor was never theirs to
  // use. The same stop the lifecycle consumer makes, with its drain budget.
  const onLaunchStopRequested = (request: LaunchStopRequest): void => {
    runRetainedStop(
      observedPass(
        "launch_stop_request",
        stop(
          {
            ...stopBase,
            runId: request.runId,
            stopReason: request.stopReason,
            ...(request.workspaceId === undefined ? {} : { workspaceId: request.workspaceId }),
          },
          {
            budgetMs: LIFECYCLE_STOP_DRAIN_BUDGET_MS,
            label: "stop requested during launch",
          },
        ),
      ),
    );
  };

  return WorkspaceStops.of({
    captureDrain,
    retained,
    stopBase,
    stop,
    onLaunchRetained,
    onLaunchStopRequested,
  });
});

/** Open on the runtimes and targets it stops with. */
export const layerNoDeps: Layer.Layer<
  WorkspaceStops,
  never,
  WorkerSettings | WorkerCredentialCipher | WorkspaceRuntimes | WorkspaceTargets | WorkerServices
> = Layer.effect(WorkspaceStops, make);

/** Owns the runtimes and targets it stops with; the root supplies settings, repositories and Boat. */
export const layer: Layer.Layer<
  WorkspaceStops,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | ControlPlaneEventBus
  | ResourceInstanceRepo
  | ResourceLinkRepo
  | ResourceNetworkRepo
  | ResourceDomainRepo
  | BoatLaunching
  | BoatRunSweeps
  | WorkerServices
> = layerNoDeps.pipe(
  Layer.provide(Layer.merge(WorkspaceRuntimesLayer.layer, WorkspaceTargetsLayer.layer)),
);
