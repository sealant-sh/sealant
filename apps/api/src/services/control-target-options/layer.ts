import {
  boatConnectMaterial,
  BoatRunControl,
  ConnectMaterialError,
  microvmEndpointTokensFromEnv,
  PairedNodeRuntimeAdapter,
  type SealantTargetDerivationOptions,
  targetDerivationOptionsFromEnv,
} from "@sealant/workspaces";
import { Effect, Layer, Option } from "effect";

import { ApiEnv } from "../../config/service.js";
import { ControlTargetOptions } from "./service.js";

export const make: Effect.Effect<SealantTargetDerivationOptions, never, ApiEnv> = Effect.gen(
  function* () {
    const env = yield* ApiEnv;
    return targetDerivationOptionsFromEnv(env, yield* microvmEndpointTokensFromEnv(env));
  },
);

export const layer: Layer.Layer<never, never, ApiEnv> = Layer.effect(ControlTargetOptions, make);

/**
 * How a request reaches a run's daemon: the process's options, plus Boat when the deployment gave
 * the API its Boat key. A Boat connection reuses the hosted access Boat gave the run in the last
 * minute, or asks Boat for it.
 */
export const requestTargetOptions: Effect.Effect<SealantTargetDerivationOptions> = Effect.gen(
  function* () {
    const options = yield* ControlTargetOptions;
    const boat = yield* Effect.serviceOption(BoatRunControl);
    const pairedNode = yield* Effect.serviceOption(PairedNodeRuntimeAdapter);
    return {
      ...options,
      ...(Option.isSome(boat) ? { boatConnectMaterial: boatConnectMaterial(boat.value) } : {}),
      ...(Option.isSome(pairedNode)
        ? {
            pairedNodeControl: ({ nodeId, ownerUserId, resourceId, runId }) =>
              pairedNode.value
                .openControlChannel({ nodeId, ownerUserId, resourceId, runId })
                .pipe(
                  Effect.mapError((error) => new ConnectMaterialError({ message: error.message })),
                ),
          }
        : {}),
    };
  },
);
