import {
  boatConnectMaterial,
  boatDrainConnectMaterial,
  createLiveMicrovmApi,
  MicrovmEndpointTokens,
  microvmRuntimeConfigFromEnv,
  targetDerivationOptionsFromEnv,
} from "@sealant/workspaces";
import { Effect, Layer, Option, type Scope } from "effect";

import { WorkerSettings } from "../../../settings/service.js";
import { BoatLaunching } from "../../boat/launching/service.js";
import { WorkspaceTargets } from "./service.js";

export const make: Effect.Effect<
  WorkspaceTargets["Service"],
  never,
  WorkerSettings | BoatLaunching | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const boatControl = Option.getOrUndefined(yield* BoatLaunching)?.control;
  // Lambda MicroVMs, where the build role (and the rest of the contract) is set: the adapter and
  // this worker's control connections share one endpoint-token cache.
  const microvmConfig = microvmRuntimeConfigFromEnv(env);
  const microvm =
    microvmConfig === undefined
      ? undefined
      : (() => {
          const api = createLiveMicrovmApi({ region: microvmConfig.region });
          const tokens = new MicrovmEndpointTokens({
            api,
            port: microvmConfig.agentPort,
            ttlMinutes: microvmConfig.endpointTokenTtlMinutes,
            refreshMarginMs: microvmConfig.endpointTokenRefreshMarginMs,
            webSocketAuth: microvmConfig.endpointWebSocketAuth,
          });
          return { api, tokens };
        })();
  const baseTargetOptions = targetDerivationOptionsFromEnv(env, microvm?.tokens);
  return WorkspaceTargets.of({
    targetOptions: {
      ...baseTargetOptions,
      ...(boatControl === undefined
        ? {}
        : { boatConnectMaterial: boatConnectMaterial(boatControl) }),
    },
    drainTargetOptions: {
      ...baseTargetOptions,
      ...(boatControl === undefined
        ? {}
        : {
            boatConnectMaterial: boatDrainConnectMaterial(boatControl),
            // A launch that failed before its control URL was recorded left a VM to drain too.
            boatEndpointOptional: true,
          }),
    },
    microvm,
  });
});

/** Over the worker's settings and its Boat's launching. */
export const layer: Layer.Layer<WorkspaceTargets, never, WorkerSettings | BoatLaunching> =
  Layer.effect(WorkspaceTargets, make);
