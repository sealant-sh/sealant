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
  makeUnavailableResourceTunnelLifecycle,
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
  const computeNodeTunnelsRepo = yield* ComputeNodeTunnelsRepo;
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

  // Propagate DB lookup errors so stop/recover NEVER silently skip resource-tunnel lifecycle.
  const runIdResolver: PairedNodeRunIdResolver = (resourceId) =>
    computeNodesRepo.getRunIdForRuntimeResource(resourceId).pipe(
      Effect.tapError((error) =>
        Effect.logError("Failed to resolve paired-node workspace runId", error),
      ),
      Effect.mapError((error) => new Error(error.message)),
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
            const nodeGatewayImage =
              env.SEALANT_NODE_RESOURCE_GATEWAY_IMAGE ?? env.SEALANT_BOAT_GATEWAY_IMAGE;
            const nodeGatewayRelayHost =
              env.SEALANT_NODE_RESOURCE_GATEWAY_RELAY_HOST ?? env.SEALANT_BOAT_GATEWAY_RELAY_HOST;
            const gatewayController =
              resourceHost?.subnets !== undefined &&
              nodeGatewayRelayHost !== undefined &&
              nodeGatewayImage !== undefined
                ? makeDockerPairedNodeGatewayController({
                    gatewayHostId: env.SEALANT_BOAT_GATEWAY_HOST_ID ?? nodeGatewayRelayHost,
                    relayHost: nodeGatewayRelayHost,
                    gatewayImage: nodeGatewayImage,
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

          // Always install the resource-link lifecycle check so resource-bound workspaces fail
          // closed whenever custody (SEALANT_CREDENTIALS_KEY) or gateway host is absent, while
          // unlinked (`resources: "none"`) paired-node runs continue working normally.
          const resourceTunnel =
            pairedNodeTunnelManager === undefined
              ? makeUnavailableResourceTunnelLifecycle({
                  links: resourceLinks,
                  tunnelsRepo: computeNodeTunnelsRepo,
                })
              : makePairedNodeResourceTunnelLifecycle({
                  links: resourceLinks,
                  manager: pairedNodeTunnelManager,
                  tunnelsRepo: computeNodeTunnelsRepo,
                });

          return yield* PairedNodeRuntimeAdapterLayer.makeWith({
            ownerResolver,
            runIdResolver,
            resourceTunnel,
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
