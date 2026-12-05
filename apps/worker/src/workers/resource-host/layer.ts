import { ResourceNetworkRepo } from "@sealant/db";
import {
  DockerResourceRuntime,
  KubernetesCallerRuntime,
  parseResourceCallers,
  repositorySubnets,
  resourceSubnetPools,
} from "@sealant/workspaces";
import { Effect, FiberSet, Layer, Option, type Scope } from "effect";

import { WorkerCredentialCipher, WorkerSettings } from "../../settings/service.js";
import { ResourceHost, type ResourceHostShape } from "./service.js";

const make: Effect.Effect<
  Option.Option<ResourceHostShape>,
  never,
  WorkerSettings | WorkerCredentialCipher | ResourceNetworkRepo | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* WorkerSettings;
  if (
    !(
      (env.DEFAULT_RUNTIME_ADAPTER === "docker" && env.DOCKER_RUNTIME_ENABLED) ||
      env.DEFAULT_RUNTIME_ADAPTER === "k8s" ||
      env.DEFAULT_RUNTIME_ADAPTER === "k3s"
    )
  )
    return Option.none();
  const credentialCipher = Option.getOrUndefined(yield* WorkerCredentialCipher);
  // The resource runtime is Promise code: its database and cipher calls run on this graph's
  // services and observers, as fibers this layer's scope interrupts when it closes.
  const run = yield* FiberSet.makeRuntimePromise();
  const openSecrets =
    credentialCipher === undefined
      ? {}
      : { openSecrets: (sealed: string) => run(credentialCipher.decrypt(sealed)) };
  const callers = parseResourceCallers(env.SEALANT_RESOURCE_CALLERS);
  if (env.DEFAULT_RUNTIME_ADAPTER === "k8s" || env.DEFAULT_RUNTIME_ADAPTER === "k3s")
    return Option.some({
      runtime: new KubernetesCallerRuntime({
        namespace: env.SEALANT_RESOURCE_K8S_NAMESPACE,
        callers,
        networkPolicyEnforced: env.SEALANT_RESOURCE_K8S_NETWORK_POLICY,
        ...openSecrets,
        ...(env.SEALANT_RESOURCE_K8S_KUBECONFIG === undefined
          ? {}
          : { kubeconfigPath: env.SEALANT_RESOURCE_K8S_KUBECONFIG }),
      }),
      subnets: undefined,
    });
  const subnets = repositorySubnets(
    yield* ResourceNetworkRepo,
    resourceSubnetPools({
      reach: env.SEALANT_RESOURCE_REACH_SUBNETS,
      egress: env.SEALANT_RESOURCE_EGRESS_SUBNETS,
    }),
    run,
  );
  return Option.some({
    subnets,
    runtime: new DockerResourceRuntime({
      callers,
      subnets,
      dockerSocketPath: env.DOCKER_SOCKET_PATH,
      ...openSecrets,
      ...(env.SEALANT_RESOURCE_CALLER_GUARD_IMAGE === undefined
        ? {}
        : { callerGuardImage: env.SEALANT_RESOURCE_CALLER_GUARD_IMAGE }),
      ...(env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE === undefined
        ? {}
        : { guardImage: env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE }),
    }),
  });
});

export const layer: Layer.Layer<
  ResourceHost,
  never,
  WorkerSettings | WorkerCredentialCipher | ResourceNetworkRepo
> = Layer.effect(ResourceHost, make);
