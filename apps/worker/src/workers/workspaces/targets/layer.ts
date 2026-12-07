import { ComputeNodesRepo } from "@sealant/db";
import {
  boatConnectMaterial,
  boatDrainConnectMaterial,
  ConnectMaterialError,
  createLiveMicrovmApi,
  microvmEndpointTokensForConfig,
  microvmRuntimeConfigFromEnv,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssClient,
  NodeWssClientRemote,
  PairedNodeRuntimeAdapterLayer,
  targetDerivationOptionsFromEnv,
  type PairedNodeOwnerResolver,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Redacted, type Scope } from "effect";

import { WorkerSettings } from "../../../settings/service.js";
import { BoatLaunching } from "../../boat/launching/service.js";
import { WorkspaceTargets } from "./service.js";

export const make: Effect.Effect<
  WorkspaceTargets["Service"],
  never,
  WorkerSettings | BoatLaunching | ComputeNodesRepo | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const boatControl = Option.getOrUndefined(yield* BoatLaunching)?.control;
  const computeNodesRepo = yield* ComputeNodesRepo;

  // Lambda MicroVMs, where the build role (and the rest of the contract) is set: the adapter and
  // this worker's control connections share one endpoint-token cache.
  const microvmConfig = microvmRuntimeConfigFromEnv(env);
  const microvm =
    microvmConfig === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const api = createLiveMicrovmApi({ region: microvmConfig.region });
          const tokens = yield* microvmEndpointTokensForConfig(microvmConfig, api);
          return { api, tokens };
        });

  const ownerResolver: PairedNodeOwnerResolver = (input) =>
    computeNodesRepo.getWorkspaceOwnerForRuntime(input).pipe(
      Effect.tapError((error) =>
        Effect.logError("Failed to resolve paired-node workspace owner", error),
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );

  // Paired compute nodes: connect to the API's live NodeWssHub via the narrow `NodeWssClient`
  // bridge so the worker can launch, stream control duplex channels, reconcile exits, recover,
  // and stop paired-node workspaces using authoritative Postgres workspace ownership.
  const pairedNode =
    env.SEALANT_INTERNAL_API_URL === undefined ||
    env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN === undefined
      ? undefined
      : yield* Effect.gen(function* () {
          const pairing = yield* NodePairingServiceLayer.make;
          const client = yield* NodeWssClientRemote.make({
            baseUrl: env.SEALANT_INTERNAL_API_URL!,
            internalToken: Redacted.make(env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN!),
          });
          return yield* PairedNodeRuntimeAdapterLayer.makeWith({ ownerResolver }).pipe(
            Effect.provideService(NodePairingService, pairing),
            Effect.provideService(NodeWssClient, client),
          );
        });

  const baseTargetOptions = targetDerivationOptionsFromEnv(env, microvm?.tokens);
  const pairedNodeControlOption =
    pairedNode === undefined
      ? {}
      : {
          pairedNodeControl: (input: Parameters<typeof pairedNode.openControlChannel>[0]) =>
            pairedNode.openControlChannel(input).pipe(
              Effect.mapError(
                (cause) =>
                  new ConnectMaterialError({
                    message: cause.message,
                    cause,
                  }),
              ),
            ),
          pairedNodeResolveOwner: ownerResolver,
        };

  return WorkspaceTargets.of({
    targetOptions: {
      ...baseTargetOptions,
      ...pairedNodeControlOption,
      ...(boatControl === undefined
        ? {}
        : { boatConnectMaterial: boatConnectMaterial(boatControl) }),
    },
    drainTargetOptions: {
      ...baseTargetOptions,
      ...pairedNodeControlOption,
      ...(boatControl === undefined
        ? {}
        : {
            boatConnectMaterial: boatDrainConnectMaterial(boatControl),
            // A launch that failed before its control URL was recorded left a VM to drain too.
            boatEndpointOptional: true,
          }),
    },
    microvm,
    pairedNode,
  });
});

/** Over the worker's settings, its Boat's launching, and the compute-nodes repository. */
export const layer: Layer.Layer<
  WorkspaceTargets,
  never,
  WorkerSettings | BoatLaunching | ComputeNodesRepo
> = Layer.effect(WorkspaceTargets, make);
