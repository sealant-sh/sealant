import type { CredentialCipher } from "@sealant/credentials";
import {
  BoatRunRepo,
  WorkspaceRuntimeInstanceRepo,
  type SealantDB,
  BoatRunRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
} from "@sealant/db";
import type { BoatExecutionTarget } from "@sealant/validators";
import { Effect, Layer, Redacted } from "effect";

import { boatGuestControlWorkerLayer } from "../../../worker/boat-allocation.js";
import { boatTargetIsCurrent } from "../../../worker/boat-current.js";
import { BoatGuestControl } from "../execution/control/service.js";
import { BoatExecutionError } from "../execution/shared.js";
import { BoatAllocationProvider } from "../provider.js";
import { BoatControlError, BoatControlMaterial } from "./service.js";

const refused = () => new BoatControlError({ reason: "refused" });

const unavailable = () => new BoatControlError({ reason: "unavailable" });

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
        const prepared = yield* control.prepare.pipe(Effect.mapError(unavailable));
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
export const layerNoDeps: Layer.Layer<BoatControlMaterial, never, Dependencies> = Layer.effect(
  BoatControlMaterial,
  make,
);

/**
 * The API's and the worker's assembly: the guest control over Boat's real API, with the
 * repositories it reads. The process root supplies the database, the cipher and the provider.
 */
export const layer: Layer.Layer<
  BoatControlMaterial,
  never,
  SealantDB | CredentialCipher | BoatAllocationProvider
> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      boatGuestControlWorkerLayer,
      BoatRunRepoLayer.layer,
      WorkspaceRuntimeInstanceRepoLayer.layer,
    ),
  ),
);
