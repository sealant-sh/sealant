import type { CredentialCipher } from "@sealant/credentials";
import {
  BoatRunRepo,
  WorkspaceRuntimeInstanceRepo,
  type SealantDB,
  BoatRunRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
} from "@sealant/db";
import type { BoatExecutionTarget } from "@sealant/validators";
import { Context, Effect, Layer, Redacted } from "effect";

import type { EffectRunner } from "../../effect-runner.js";
import type { WebSocketConnectMaterial } from "../../sealantd/runtime.js";
import type { SealantTargetDerivationOptions } from "../../sealantd/target.js";
import { boatGuestControlWorkerLayer } from "../../worker/boat-allocation.js";
import { boatTargetIsCurrent } from "../../worker/boat-current.js";
import { BoatGuestControl } from "./execution/control/service.js";
import { BoatExecutionError } from "./execution/shared.js";
import { BoatAllocationProvider } from "./provider.js";

/**
 * Why a Boat run's control connection was not opened. `refused`: the run is not this deployment's
 * Boat run on that sandbox (for `connectMaterial`, its current one: ready and not stopping), or
 * Boat reports a VM that is not the one sealant launched.
 * `unavailable`: the database, the sealed record or Boat's API failed. The message never carries
 * the provider key, the run's bearer or the hosted cookie.
 */
export class BoatControlError extends Error {
  readonly _tag = "BoatControlError";
  constructor(readonly reason: "refused" | "unavailable") {
    super(`Boat interactive control ${reason}`);
  }
}

/**
 * Fresh connect material for one control connection to a running Boat run: the run's control URL,
 * its bearer and the hosted-proxy headers, with the hosted cookie Boat issued the run (reused for
 * a minute: Boat's hosted token is stable, SLNT-1410).
 */
export class BoatControlMaterial extends Context.Service<
  BoatControlMaterial,
  {
    readonly connectMaterial: (
      runId: string,
      sandboxId: string,
    ) => Effect.Effect<WebSocketConnectMaterial, BoatControlError>;
    /**
     * The same material for the worker's drains, which must reach a daemon whose run is stopping
     * or never became ready: its FINAL flush is what they are there to ask for. It requires only
     * this deployment's run, on this sandbox, with the bearer its launch sealed, and Boat's own
     * labels on the VM. It opens nothing for another deployment's run or another sandbox. Never
     * for a caller that acts for a user: exec jobs and the API use `connectMaterial`.
     */
    readonly drainMaterial: (
      runId: string,
      sandboxId: string,
    ) => Effect.Effect<WebSocketConnectMaterial, BoatControlError>;
  }
>()("@sealant/workspaces/boat/BoatControlMaterial") {}

/**
 * Control material for any run of the install, opened with the key of the account the run was
 * created under: the API's routing over each account's own {@link BoatControlMaterial}. A tag of its
 * own, so a consumer that yields one account's control never gets the router, nor the reverse.
 */
export class BoatRunControl extends Context.Service<
  BoatRunControl,
  BoatControlMaterial["Service"]
>()("@sealant/workspaces/boat/BoatRunControl") {}

const refused = () => new BoatControlError("refused");
const unavailable = () => new BoatControlError("unavailable");
/** Execution failures that mean "not this run" refuse; every other failure is unavailability. */
const executionFailure = (error: unknown) =>
  error instanceof BoatExecutionError &&
  (error.code === "target-mismatch" || error.code === "invocation-held")
    ? refused()
    : unavailable();

type Dependencies =
  | BoatRunRepo
  | WorkspaceRuntimeInstanceRepo
  | BoatGuestControl
  | BoatAllocationProvider;
const make: Effect.Effect<BoatControlMaterial["Service"], never, Dependencies> = Effect.gen(
  function* () {
    const runs = yield* BoatRunRepo;
    const instances = yield* WorkspaceRuntimeInstanceRepo;
    const execution = yield* BoatGuestControl;
    const { deploymentId } = yield* BoatAllocationProvider;
    /** The run is ready, not being stopped, on this sandbox, and its row is bound to it. */
    const current = (target: BoatExecutionTarget) =>
      Effect.gen(function* () {
        const instance = yield* instances.getRuntimeInstanceByRunId(target.runId);
        const ready =
          instance?.adapter === "boat" &&
          instance.status === "ready" &&
          instance.stopReason === null &&
          instance.resourceId === target.sandboxId &&
          (yield* boatTargetIsCurrent(target).pipe(Effect.provideService(BoatRunRepo, runs)));
        if (!ready) return yield* Effect.fail(refused());
      }).pipe(
        Effect.catch((error) =>
          Effect.fail(error instanceof BoatControlError ? error : unavailable()),
        ),
      );
    /** This deployment's run on this sandbox, as its row bound it. */
    const owned = (runId: string, sandboxId: string) =>
      Effect.gen(function* () {
        const run = yield* runs.get(runId).pipe(Effect.mapError(() => unavailable()));
        const target = run?.target;
        if (
          target == null ||
          target.runId !== runId ||
          target.sandboxId !== sandboxId ||
          target.deploymentId !== deploymentId
        )
          return yield* Effect.fail(refused());
        return target;
      });
    /**
     * Unseals the run's bearer, and uses the hosted cookie Boat gave the run in the last minute, or
     * checks Boat's labels on the VM and asks Boat for one (`BoatGuestControl.control`).
     */
    const open = (target: BoatExecutionTarget) =>
      Effect.gen(function* () {
        const control = Redacted.value(
          yield* execution.control(target).pipe(Effect.mapError(executionFailure)),
        );
        if (
          control.kind !== "websocket" ||
          control.auth === undefined ||
          control.prepare === undefined
        )
          return yield* Effect.fail(unavailable());
        const prepared = yield* Effect.tryPromise({ try: control.prepare, catch: unavailable });
        return { url: control.url, auth: control.auth, headers: prepared.headers ?? {} };
      });
    const connectMaterial = Effect.fn("sealant.boat.get_control_material")(function* (
      runId: string,
      sandboxId: string,
    ) {
      const target = yield* owned(runId, sandboxId);
      yield* current(target);
      const material = yield* open(target);
      // A Stop that won while Boat answered keeps this connection closed.
      yield* current(target);
      return material;
    });
    const drainMaterial = Effect.fn("sealant.boat.get_drain_material")(function* (
      runId: string,
      sandboxId: string,
    ) {
      return yield* open(yield* owned(runId, sandboxId));
    });
    return BoatControlMaterial.of({ connectMaterial, drainMaterial });
  },
);

/** Open assembly for tests that bring their own guest control and repositories. */
export const boatControlMaterialLayerNoDeps: Layer.Layer<BoatControlMaterial, never, Dependencies> =
  Layer.effect(BoatControlMaterial, make);

/**
 * The API's and the worker's assembly: the guest control over Boat's real API, with the
 * repositories it reads. The process root supplies the database, the cipher and the provider.
 */
export const boatControlMaterialLayer: Layer.Layer<
  BoatControlMaterial,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider
> = boatControlMaterialLayerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      boatGuestControlWorkerLayer,
      BoatRunRepoLayer.layer,
      WorkspaceRuntimeInstanceRepoLayer.layer,
    ),
  ),
);

/** The target-derivation hook, one fresh connect material per WebSocket upgrade. */
export const boatConnectMaterial =
  (
    service: BoatControlMaterial["Service"],
    /** Runs the read on the hook's owner's services and observers. */
    run: EffectRunner,
  ): NonNullable<SealantTargetDerivationOptions["boatConnectMaterial"]> =>
  (runId, sandboxId) =>
    run(service.connectMaterial(runId, sandboxId));

/**
 * The same hook for the worker's own drains (the stop consumer, the reapers, the recovery sweep
 * and the exit reconciler): it opens for a run that is stopping or never became ready.
 */
export const boatDrainConnectMaterial =
  (
    service: BoatControlMaterial["Service"],
    /** Runs the read on the hook's owner's services and observers. */
    run: EffectRunner,
  ): NonNullable<SealantTargetDerivationOptions["boatConnectMaterial"]> =>
  (runId, sandboxId) =>
    run(service.drainMaterial(runId, sandboxId));
