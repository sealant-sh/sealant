import { CredentialCipher } from "@sealant/credentials";
import {
  ComputeNodesRepo,
  ComputeNodeTunnelsRepo,
  ControlPlaneEventBus,
  ResourceInstanceRepo,
  ResourceLinkRepo,
  type ResourceNetworkRepo,
} from "@sealant/db";
import {
  boatConnectMaterial,
  boatDrainConnectMaterial,
  ConnectMaterialError,
  createLiveMicrovmApi,
  makeDockerPairedNodeGatewayController,
  makePairedNodeResourceTunnelLifecycle,
  makeUnavailableGatewayController,
  microvmEndpointTokensForConfig,
  microvmRuntimeConfigFromEnv,
  NodePairingService,
  NodePairingServiceLayer,
  NodeWssClient,
  NodeWssClientRemote,
  PairedNodeGatewayController,
  PairedNodeResourceTunnelManagerLayer,
  PairedNodeRuntimeAdapterLayer,
  ResourceTunnelCarrier,
  ResourceTunnelCarrierLayer,
  targetDerivationOptionsFromEnv,
  type PairedNodeOwnerResolver,
  type PairedNodeResourceTunnelManagerService,
  type PairedNodeRunIdResolver,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Redacted, type Scope } from "effect";

import { WorkerCredentialCipher, WorkerSettings } from "../../../settings/service.js";
import { BoatLaunching } from "../../boat/launching/service.js";
import * as ResourceHostModule from "../../resource-host/layer.js";
import { ResourceHost } from "../../resource-host/service.js";
import { WorkspaceAssemblyError } from "../shared.js";
import { WorkspaceTargets } from "./service.js";

export const make: Effect.Effect<
  WorkspaceTargets["Service"],
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | BoatLaunching
  | ResourceHost
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | ResourceLinkRepo
  | ResourceInstanceRepo
  | ControlPlaneEventBus
  | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  const workerCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
  const boatControl = Option.getOrUndefined(yield* BoatLaunching)?.control;
  const resourceHost = Option.getOrUndefined(yield* ResourceHost);
  const computeNodesRepo = yield* ComputeNodesRepo;
  const resourceLinks = yield* ResourceLinkRepo;
  const resourceInstances = yield* ResourceInstanceRepo;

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

  const runIdResolver: PairedNodeRunIdResolver = (resourceId) =>
    computeNodesRepo.getRunIdForRuntimeResource(resourceId).pipe(
      Effect.tapError((error) =>
        Effect.logError("Failed to resolve paired-node workspace runId", error),
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );

  // Paired compute nodes: connect to the API's live NodeWssHub via the narrow `NodeWssClient`
  // bridge so the worker can launch, stream control duplex channels, manage WireGuard-over-WSS
  // resource tunnels, reconcile exits, recover, and stop paired-node workspaces using authoritative
  // Postgres ownership and durable tunnel custody.
  let pairedNodeTunnelManager: PairedNodeResourceTunnelManagerService | undefined;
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

          if (workerCipher !== undefined) {
            const carrier = yield* ResourceTunnelCarrierLayer.make.pipe(
              Effect.mapError(
                (cause) =>
                  new WorkspaceAssemblyError({
                    message: "Paired-node resource tunnel carrier configuration is invalid.",
                    cause,
                  }),
              ),
            );
            const gatewayController =
              resourceHost?.subnets !== undefined &&
              env.SEALANT_BOAT_GATEWAY_RELAY_HOST !== undefined &&
              env.SEALANT_BOAT_GATEWAY_IMAGE !== undefined
                ? makeDockerPairedNodeGatewayController({
                    relayHost: env.SEALANT_BOAT_GATEWAY_RELAY_HOST,
                    gatewayImage: env.SEALANT_BOAT_GATEWAY_IMAGE,
                    subnets: resourceHost.subnets,
                    resources: resourceHost.runtime,
                    links: resourceLinks,
                    instances: resourceInstances,
                    dockerSocketPath: env.DOCKER_SOCKET_PATH,
                  })
                : makeUnavailableGatewayController();

            pairedNodeTunnelManager = yield* PairedNodeResourceTunnelManagerLayer.make.pipe(
              Effect.provideService(NodePairingService, pairing),
              Effect.provideService(NodeWssClient, client),
              Effect.provideService(ResourceTunnelCarrier, carrier),
              Effect.provideService(PairedNodeGatewayController, gatewayController),
              Effect.provideService(CredentialCipher, workerCipher),
            );
          }

          const resourceTunnel =
            pairedNodeTunnelManager === undefined
              ? undefined
              : makePairedNodeResourceTunnelLifecycle({
                  links: resourceLinks,
                  manager: pairedNodeTunnelManager,
                });

          return yield* PairedNodeRuntimeAdapterLayer.makeWith({
            ownerResolver,
            runIdResolver,
            ...(resourceTunnel === undefined ? {} : { resourceTunnel }),
          }).pipe(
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
    pairedNodeTunnelManager,
  });
});

export const layerNoDeps: Layer.Layer<
  WorkspaceTargets,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | BoatLaunching
  | ResourceHost
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | ResourceLinkRepo
  | ResourceInstanceRepo
  | ControlPlaneEventBus
> = Layer.effect(WorkspaceTargets, make);

/** Over the worker's settings, resource host, Boat launching, and compute-node repositories. */
export const layer: Layer.Layer<
  WorkspaceTargets,
  WorkspaceAssemblyError,
  | WorkerSettings
  | WorkerCredentialCipher
  | BoatLaunching
  | ComputeNodesRepo
  | ComputeNodeTunnelsRepo
  | ResourceLinkRepo
  | ResourceInstanceRepo
  | ResourceNetworkRepo
  | ControlPlaneEventBus
> = layerNoDeps.pipe(Layer.provide(ResourceHostModule.layer));
