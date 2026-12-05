import { BoatRunRepo, BoatRunRepoLayer, type SealantDB } from "@sealant/db";
import { Effect, Layer } from "effect";

import { BoatAllocationProvider } from "../../provider.js";
import * as BoatVmCreateLayer from "../create/layer.js";
import { BoatVmCreate } from "../create/service.js";
import { BoatAllocationError, loadRun } from "../shared.js";
import { BoatVmReconciler, type BoatVmReconcilerService } from "./service.js";

export const make: Effect.Effect<
  BoatVmReconciler["Service"],
  never,
  BoatRunRepo | BoatAllocationProvider | BoatVmCreate
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const { deploymentId } = yield* BoatAllocationProvider;
  const creating = yield* BoatVmCreate;

  const reconcile = Effect.fn("sealant.boat.reconcile_creates")(function* (
    input: Parameters<BoatVmReconcilerService["reconcile"]>[0],
  ) {
    const ids = yield* runs.listUnresolved({
      deploymentId,
      limit: input.limit,
      ...(input.after === undefined ? {} : { after: input.after }),
    });
    const entries = yield* Effect.forEach(
      ids,
      (id) =>
        Effect.gen(function* () {
          const run = yield* loadRun(runs, id);
          if (run.absentAt !== null) return "deleted" as const;
          // A live launch owns its run until it finishes or its lease lapses.
          if (yield* runs.launchInFlight(id)) return "pending" as const;
          const resolved = yield* creating.resolve(id, undefined);
          if (resolved.target !== null) return "bound" as const;
          // A VM on record that nothing bound: its launch binds it, or, once its run is over, its
          // stop removes it. Nothing is asked of it here.
          return (yield* runs.isActive(id)) ? ("pending" as const) : ("held" as const);
        }).pipe(
          Effect.timeout(120_000),
          Effect.catch((error) =>
            Effect.succeed(
              error instanceof BoatAllocationError
                ? error.code === "allocation-held"
                  ? ("held" as const)
                  : error.code === "allocation-pending"
                    ? ("pending" as const)
                    : ("unavailable" as const)
                : ("unavailable" as const),
            ),
          ),
          Effect.flatMap((outcome) =>
            // Why it is held, as its row says now: a conflict is an operator's to look at.
            (outcome === "held" ? runs.get(id) : Effect.succeed(undefined)).pipe(
              Effect.orElseSucceed(() => undefined),
              Effect.map((held) => ({
                runId: id,
                outcome,
                ...(held?.heldReason == null ? {} : { held: held.heldReason }),
              })),
            ),
          ),
        ),
      { concurrency: 4 },
    );
    const last = ids.at(-1);
    return { entries, ...(ids.length === input.limit && last !== undefined ? { next: last } : {}) };
  });
  return BoatVmReconciler.of({ reconcile });
});

/** Open assembly for tests that bring their own repositories, provider and create. */
export const layerNoDeps: Layer.Layer<
  BoatVmReconciler,
  never,
  BoatRunRepo | BoatAllocationProvider | BoatVmCreate
> = Layer.effect(BoatVmReconciler, make);

/** Owns its repository and the create; the account's provider is the worker's or the test's. */
export const layer: Layer.Layer<BoatVmReconciler, never, SealantDB | BoatAllocationProvider> =
  layerNoDeps.pipe(Layer.provide(Layer.mergeAll(BoatRunRepoLayer.layer, BoatVmCreateLayer.layer)));
