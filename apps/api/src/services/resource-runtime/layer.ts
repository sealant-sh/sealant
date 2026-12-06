import { CredentialCipher } from "@sealant/credentials";
import { ResourceNetworkRepo } from "@sealant/db";
import { captureServices } from "@sealant/observability";
import {
  DockerResourceRuntime,
  hostBridge,
  KubernetesCallerRuntime,
  parseResourceCallers,
  repositorySubnets,
  resourceSubnetPools,
} from "@sealant/workspaces";
import { Effect, Layer, type Scope } from "effect";

import { ApiEnv } from "../../config/service.js";
import { ResourceRuntimeHost } from "./service.js";

export const make: Effect.Effect<
  ResourceRuntimeHost["Service"],
  never,
  ResourceNetworkRepo | CredentialCipher | ApiEnv | Scope.Scope
> = Effect.gen(function* () {
  const env = yield* ApiEnv;
  const cipher = yield* CredentialCipher;
  // The resource runtime is Promise code: its database and cipher calls run on this graph's
  // services and observers (a host bridge; see `hostBridge`), without the layer build's scope,
  // span or log annotations (`captureServices`).
  const context = yield* captureServices<never>();
  const run = hostBridge(context);
  const openSecrets = (sealed: string) => run(cipher.decrypt(sealed));
  const callers = parseResourceCallers(env.SEALANT_RESOURCE_CALLERS);
  if (env.DEFAULT_RUNTIME_ADAPTER === "k8s" || env.DEFAULT_RUNTIME_ADAPTER === "k3s")
    return {
      kind: "kubernetes",
      secretEnvAvailable: env.SEALANT_CREDENTIALS_KEY !== undefined,
      runtime: new KubernetesCallerRuntime({
        namespace: env.SEALANT_RESOURCE_K8S_NAMESPACE,
        callers,
        openSecrets,
        networkPolicyEnforced: env.SEALANT_RESOURCE_K8S_NETWORK_POLICY,
        ...(env.SEALANT_RESOURCE_K8S_KUBECONFIG === undefined
          ? {}
          : { kubeconfigPath: env.SEALANT_RESOURCE_K8S_KUBECONFIG }),
      }),
    } as const;
  if (env.DEFAULT_RUNTIME_ADAPTER !== "docker") {
    return { kind: "unsupported", runtime: env.DEFAULT_RUNTIME_ADAPTER } as const;
  }
  const network = yield* ResourceNetworkRepo;
  const pools = resourceSubnetPools({
    reach: env.SEALANT_RESOURCE_REACH_SUBNETS,
    egress: env.SEALANT_RESOURCE_EGRESS_SUBNETS,
  });
  return {
    kind: "docker",
    secretEnvAvailable: env.SEALANT_CREDENTIALS_KEY !== undefined,
    runtime: new DockerResourceRuntime({
      callers,
      openSecrets,
      ...(env.SEALANT_RESOURCE_CALLER_GUARD_IMAGE === undefined
        ? {}
        : { callerGuardImage: env.SEALANT_RESOURCE_CALLER_GUARD_IMAGE }),
      subnets: repositorySubnets(network, pools, context),
      dockerSocketPath: env.DOCKER_SOCKET_PATH,
      ...(env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE === undefined
        ? {}
        : { guardImage: env.SEALANT_DOCKER_NETWORK_GUARD_IMAGE }),
    }),
  } as const;
});

export const layer: Layer.Layer<
  ResourceRuntimeHost,
  never,
  ResourceNetworkRepo | CredentialCipher | ApiEnv
> = Layer.effect(ResourceRuntimeHost, make);
