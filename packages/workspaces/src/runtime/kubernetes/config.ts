/**
 * Kubernetes runtime configuration (docs/kubernetes-support-design.md §D5).
 *
 * Everything the adapter needs is validated here, once, from the worker's environment. Nothing in
 * this file touches the cluster. Docker deployments never construct this — the adapter is only
 * built when the worker is configured for Kubernetes.
 */
import { workspaceImagePlatformSchema, type WorkspaceImagePlatform } from "@sealant/validators";
import { NonEmpty, StrictStruct, TrimmedNonEmpty, schemaIssues } from "@sealant/validators/schema";
import { Effect, Result, Schema } from "effect";

import { processImagePlatform, workspaceImagePlatformOf } from "../../buildkit/platform.js";
import { parseDockerRegistryMirrors } from "../docker-registry-mirrors.js";

/** RFC 1123 label: what namespaces, names and most identifiers must satisfy. */
const dnsLabelSchema = TrimmedNonEmpty.check(
  Schema.isMaxLength(63),
  Schema.isPattern(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, { message: "must be a DNS-1123 label" }),
);

/** RFC 1123 subdomain (Secret/PriorityClass/RuntimeClass names allow dots). */
const dnsSubdomainSchema = TrimmedNonEmpty.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/, {
    message: "must be a DNS-1123 subdomain",
  }),
);

/** Kubernetes resource quantity (`500m`, `2`, `4Gi`, `1.5G`, `512Mi`). */
const quantitySchema = Schema.Trim.check(
  Schema.isPattern(/^[0-9]+(\.[0-9]+)?(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/, {
    message: "must be a Kubernetes quantity",
  }),
);

const absoluteNormalizedPath = Schema.Trim.check(
  Schema.isMinLength(2),
  Schema.makeFilter((value) => value.startsWith("/") || "must be absolute"),
  Schema.makeFilter(
    (value) =>
      value.split("/").every((segment) => segment !== "." && segment !== "..") ||
      "must not contain '.' or '..' segments",
  ),
  Schema.makeFilter(
    (value) => (!value.includes("//") && !value.endsWith("/")) || "must be normalized",
  ),
);

/** One entry of `SEALANT_K8S_VOLUME_MAPPINGS`. */
export const volumeMappingSchema = StrictStruct({
  /** Canonical absolute root in the runtime-neutral path namespace (e.g. the Mend store root). */
  logicalRoot: absoluteNormalizedPath,
  /** The RWX claim that holds everything under `logicalRoot`. */
  claimName: dnsSubdomainSchema,
  /** Force read-only at the volume level regardless of what intents ask for. Default false. */
  readOnly: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
});

export type VolumeMapping = typeof volumeMappingSchema.Type;

const isDescendant = (candidate: string, root: string): boolean => candidate.startsWith(`${root}/`);

/** Mappings must be unambiguous: no root equal to or nested in another, no claim reused. */
export const volumeMappingsSchema = Schema.Array(volumeMappingSchema).check(
  Schema.isMinLength(1),
  Schema.makeFilter((mappings) => {
    const issues: Array<Schema.FilterIssue> = [];

    for (const [index, mapping] of mappings.entries()) {
      for (const [otherIndex, other] of mappings.entries()) {
        if (index === otherIndex) {
          continue;
        }
        if (mapping.logicalRoot === other.logicalRoot) {
          issues.push({
            path: [index, "logicalRoot"],
            issue: `logicalRoot '${mapping.logicalRoot}' is listed more than once`,
          });
        } else if (isDescendant(mapping.logicalRoot, other.logicalRoot)) {
          issues.push({
            path: [index, "logicalRoot"],
            issue: `logicalRoot '${mapping.logicalRoot}' overlaps '${other.logicalRoot}'`,
          });
        }
        if (index < otherIndex && mapping.claimName === other.claimName) {
          issues.push({
            path: [otherIndex, "claimName"],
            issue: `claimName '${mapping.claimName}' is mapped to more than one root`,
          });
        }
      }
    }

    return issues;
  }),
);

export const certManagerIssuerSchema = StrictStruct({
  name: dnsSubdomainSchema,
  kind: Schema.Literals(["Issuer", "ClusterIssuer"]).pipe(
    Schema.withDecodingDefault(Effect.succeed("Issuer")),
  ),
  group: TrimmedNonEmpty.pipe(Schema.withDecodingDefault(Effect.succeed("cert-manager.io"))),
});

export const resourceRequirementsSchema = StrictStruct({
  requests: StrictStruct({ cpu: quantitySchema, memory: quantitySchema }),
  limits: StrictStruct({ cpu: quantitySchema, memory: quantitySchema }),
});

/**
 * The daemon image for `tooling.services.docker` on Kubernetes. The Docker adapter pins its own
 * copy (`docker-runtime-adapter.ts`); the two are separate constants on purpose — the Docker
 * argv is golden-tested and must not move when this one is bumped.
 */
export const DEFAULT_DOCKER_SERVICE_IMAGE = "docker:28.5.2-dind-rootless";

/**
 * Workspace-scoped Docker on Kubernetes (docs/kubernetes-support-design.md §D5, DinD). Off by
 * default: enabling it makes every Docker-enabled workspace Pod user-namespaced with a
 * `privileged` rootless-dind sidecar, which the operator must consent to — the same framing as
 * `allowedWorkspaceServiceAccounts`.
 */
export const dockerServiceConfigSchema = StrictStruct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  image: TrimmedNonEmpty.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_DOCKER_SERVICE_IMAGE)),
  ),
  /** `sizeLimit` of the emptyDir holding the daemon's image graph; the kubelet evicts past it. */
  graphSize: quantitySchema.pipe(Schema.withDecodingDefault(Effect.succeed("20Gi"))),
  /** Applied to the sidecar container; the workspace container keeps `resources`. */
  resources: resourceRequirementsSchema.pipe(
    Schema.withDecodingDefault(
      Effect.succeed({
        requests: { cpu: "100m", memory: "256Mi" },
        limits: { cpu: "2", memory: "2Gi" },
      }),
    ),
  ),
  /**
   * Origins the daemon asks first for a Docker Hub image (`SEALANT_DOCKER_REGISTRY_MIRRORS`), as
   * `parseDockerRegistryMirrors` returns them; it falls back to Docker Hub when a mirror fails.
   * The sidecar shares the Pod's network, so a cluster Service name resolves as it does for the
   * workspace, subject to the namespace's egress policy.
   */
  registryMirrors: Schema.Array(Schema.String).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
});

export type DockerServiceConfig = typeof dockerServiceConfigSchema.Type;

export const kubernetesRuntimeConfigSchema = StrictStruct({
  /** Where workspace Pods live. The worker's RBAC is scoped to this namespace. */
  namespace: dnsLabelSchema,
  /** ServiceAccount for workspace Pods (token never mounted; see manifests). */
  workspaceServiceAccount: dnsSubdomainSchema.pipe(
    Schema.withDecodingDefault(Effect.succeed("sealant-workspace")),
  ),
  /**
   * ServiceAccount names a blueprint may explicitly request via
   * `runtime.kubernetes.serviceAccountName` (cluster-env-sources design). Each entry is a trust
   * grant the operator makes deliberately — typically an IRSA/Workload-Identity SA. Empty (the
   * default) means explicit requests are refused; `automountServiceAccountToken` stays false
   * either way.
   */
  allowedWorkspaceServiceAccounts: Schema.Array(dnsSubdomainSchema).pipe(
    Schema.withDecodingDefault(Effect.succeed([])),
  ),
  /** Logical root → RWX claim. Every mount-sourced path must fall under exactly one root. */
  volumeMappings: volumeMappingsSchema,
  /** Port sealantd's WSS frontend listens on inside the Pod and the Service exposes. */
  controlPort: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(1),
    Schema.isLessThanOrEqualTo(65535),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(7443))),
  /** Optional imagePullSecret for the workspace image registry. */
  imagePullSecret: Schema.optional(dnsSubdomainSchema),
  workspacePriorityClass: Schema.optional(dnsSubdomainSchema),
  hotPoolPriorityClass: Schema.optional(dnsSubdomainSchema),
  /** Applied to every workspace container. */
  resources: resourceRequirementsSchema,
  /** cert-manager issuer that signs per-workspace server certificates. */
  certManagerIssuer: certManagerIssuerSchema,
  /** Only set `runtimeClassName` when the operator enabled a gVisor RuntimeClass. */
  gvisorRuntimeClass: Schema.optional(dnsSubdomainSchema),
  /** Workspace-scoped Docker (rootless dind sidecar); refused unless `enabled`. */
  docker: dockerServiceConfigSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /**
   * Optional RWX claim for launch material too large for a Secret (dotfiles archives). The
   * worker must have the claim mounted at `stagingMountPath`; its logical root must appear in
   * `volumeMappings` so the Pod can mount the per-run subdirectory.
   */
  staging: Schema.optional(
    StrictStruct({
      logicalRoot: absoluteNormalizedPath,
      /** Where the worker Pod sees that same claim (usually identical to logicalRoot). */
      mountPath: absoluteNormalizedPath,
    }),
  ),
  /** Soft budget for the launch Secret; Kubernetes enforces 1 MiB, we stay well under. */
  launchSecretBudgetBytes: Schema.Int.check(
    Schema.isGreaterThanOrEqualTo(64 * 1024),
    Schema.isLessThanOrEqualTo(1024 * 1024),
  ).pipe(Schema.withDecodingDefault(Effect.succeed(768 * 1024))),
  readinessTimeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1000)).pipe(
    Schema.withDecodingDefault(Effect.succeed(300_000)),
  ),
  /**
   * The workspace Pod's `terminationGracePeriodSeconds`: how long a planned stop waits after
   * SIGTERM before the kubelet kills it. sealantd flushes its capture queue on SIGTERM, and a
   * capture-sourced workspace's unsaved work lives in that queue, so the default is generous
   * (Kubernetes' own is 30 s). A fenced stop overrides it per delete.
   */
  terminationGracePeriodSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefault(Effect.succeed(120)),
  ),
  /**
   * The same window for a capture-sourced workspace Pod: its daemon's final flush ships until
   * everything is registered, bulk included, so it gets far longer. A fenced stop overrides it.
   */
  captureTerminationGracePeriodSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
    Schema.withDecodingDefault(Effect.succeed(3600)),
  ),
  /** Spread Pods across nodes; `k3s` defaults this off (single-node is common). */
  topologySpread: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  /** Pin workspace Pods to a node pool (e.g. `{ "sealant.sh/pool": "workspaces" }`). */
  nodeSelector: Schema.Record(NonEmpty, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
  /**
   * What workspace images are built for (`kubernetesImagePlatform`). Workspace Pods and build Jobs
   * select nodes of its architecture (`kubernetes.io/arch`) beside `nodeSelector`, so an image
   * never lands on a node that cannot run it. Absent: no architecture is selected.
   */
  imagePlatform: Schema.optional(workspaceImagePlatformSchema),
  /** Development/test only: path to a kubeconfig instead of in-cluster configuration. */
  kubeconfigPath: Schema.optional(TrimmedNonEmpty),
  /** Stamped on every object; lets operators see which worker created a resource. */
  managedBy: dnsLabelSchema.pipe(Schema.withDecodingDefault(Effect.succeed("sealant"))),
});

export type KubernetesRuntimeConfig = typeof kubernetesRuntimeConfigSchema.Type;

/** Label keys (documented; NetworkPolicies and operators select on them). */
export const LABEL_MANAGED_BY = "app.kubernetes.io/managed-by";
export const LABEL_COMPONENT = "app.kubernetes.io/component";
export const LABEL_WORKSPACE_ID = "sealant.sh/workspace-id";
export const LABEL_RUN_ID = "sealant.sh/run-id";
export const LABEL_ADAPTER = "sealant.sh/runtime-adapter";
export const LABEL_PRINCIPAL = "sealant.sh/principal";
export const LABEL_POOL = "sealant.sh/pool";
export const COMPONENT_WORKSPACE = "workspace";

/**
 * Shape of the raw environment the worker parses; kept separate so `@sealant/validators` owns
 * the env grammar while this package owns the semantic validation above.
 */
export interface KubernetesRuntimeEnvLike {
  readonly SEALANT_K8S_NAMESPACE?: string | undefined;
  readonly SEALANT_K8S_WORKSPACE_SERVICE_ACCOUNT?: string | undefined;
  readonly SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS?: string | undefined;
  readonly SEALANT_K8S_VOLUME_MAPPINGS?: string | undefined;
  readonly SEALANT_K8S_CONTROL_PORT?: number | undefined;
  readonly SEALANT_K8S_IMAGE_PULL_SECRET?: string | undefined;
  readonly SEALANT_K8S_WORKSPACE_PRIORITY_CLASS?: string | undefined;
  readonly SEALANT_K8S_HOT_POOL_PRIORITY_CLASS?: string | undefined;
  readonly SEALANT_K8S_DEFAULT_CPU_REQUEST?: string | undefined;
  readonly SEALANT_K8S_DEFAULT_MEMORY_REQUEST?: string | undefined;
  readonly SEALANT_K8S_DEFAULT_CPU_LIMIT?: string | undefined;
  readonly SEALANT_K8S_DEFAULT_MEMORY_LIMIT?: string | undefined;
  readonly SEALANT_K8S_CERT_ISSUER_NAME?: string | undefined;
  readonly SEALANT_K8S_CERT_ISSUER_KIND?: "Issuer" | "ClusterIssuer" | undefined;
  readonly SEALANT_K8S_GVISOR_RUNTIME_CLASS?: string | undefined;
  readonly SEALANT_K8S_STAGING_LOGICAL_ROOT?: string | undefined;
  readonly SEALANT_K8S_STAGING_MOUNT_PATH?: string | undefined;
  readonly SEALANT_K8S_READINESS_TIMEOUT_MS?: number | undefined;
  readonly SEALANT_K8S_TERMINATION_GRACE_SECONDS?: number | undefined;
  readonly SEALANT_K8S_CAPTURE_TERMINATION_GRACE_SECONDS?: number | undefined;
  readonly SEALANT_K8S_TOPOLOGY_SPREAD?: boolean | undefined;
  readonly SEALANT_K8S_WORKSPACE_NODE_SELECTOR?: string | undefined;
  readonly SEALANT_K8S_KUBECONFIG?: string | undefined;
  readonly SEALANT_K8S_DOCKER_ENABLED?: boolean | undefined;
  readonly SEALANT_K8S_DOCKER_IMAGE?: string | undefined;
  readonly SEALANT_K8S_DOCKER_GRAPH_SIZE?: string | undefined;
  readonly SEALANT_K8S_DOCKER_CPU_REQUEST?: string | undefined;
  readonly SEALANT_K8S_DOCKER_MEMORY_REQUEST?: string | undefined;
  readonly SEALANT_K8S_DOCKER_CPU_LIMIT?: string | undefined;
  readonly SEALANT_K8S_DOCKER_MEMORY_LIMIT?: string | undefined;
  readonly SEALANT_DOCKER_REGISTRY_MIRRORS?: string | undefined;
  readonly SEALANT_WORKSPACE_IMAGE_PLATFORM?: WorkspaceImagePlatform | undefined;
}

/** The node label every kubelet sets to its architecture (`amd64`, `arm64`). */
export const NODE_ARCH_LABEL = "kubernetes.io/arch";

/**
 * What workspace images are built for on a cluster: the arch the operator pins
 * (`SEALANT_WORKSPACE_IMAGE_PLATFORM`), else the one the workspace node selector names, else the
 * worker's own node's. The worker may run on another pool than workspaces do (an amd64 control
 * plane beside an arm64 workspace pool), so its own architecture is only the last word.
 */
export const kubernetesImagePlatform = (
  pinned: WorkspaceImagePlatform | undefined,
  nodeSelector: Readonly<Record<string, string>>,
): WorkspaceImagePlatform => {
  const selected = nodeSelector[NODE_ARCH_LABEL];
  const fromSelector = selected === undefined ? undefined : workspaceImagePlatformOf(selected);
  if (selected !== undefined && fromSelector === undefined) {
    throw new KubernetesRuntimeConfigError(
      `SEALANT_K8S_WORKSPACE_NODE_SELECTOR selects ${NODE_ARCH_LABEL}=${selected}; workspace images are built for amd64 and arm64.`,
    );
  }
  if (pinned !== undefined && fromSelector !== undefined && pinned !== fromSelector) {
    throw new KubernetesRuntimeConfigError(
      `SEALANT_WORKSPACE_IMAGE_PLATFORM is ${pinned}, but SEALANT_K8S_WORKSPACE_NODE_SELECTOR selects ${NODE_ARCH_LABEL}=${String(selected)}: workspace Pods would land on nodes that cannot run their images.`,
    );
  }
  return pinned ?? fromSelector ?? processImagePlatform();
};

export class KubernetesRuntimeConfigError extends Error {
  override readonly name = "KubernetesRuntimeConfigError";
}

const parseJsonObject = (key: string, raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new KubernetesRuntimeConfigError(
      `${key} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

const parseMappings = (raw: string): unknown => {
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new KubernetesRuntimeConfigError(
      `SEALANT_K8S_VOLUME_MAPPINGS is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
};

/**
 * Build the runtime config from env. Returns `undefined` when `SEALANT_K8S_NAMESPACE` is unset
 * (the worker is not configured for Kubernetes); throws a readable error when it is set but the
 * rest is incomplete or invalid.
 */
const registryMirrorsOf = (raw: string): readonly string[] => {
  try {
    return parseDockerRegistryMirrors(raw);
  } catch (error) {
    throw new KubernetesRuntimeConfigError(
      error instanceof Error ? error.message : "SEALANT_DOCKER_REGISTRY_MIRRORS is invalid.",
    );
  }
};

export const kubernetesRuntimeConfigFromEnv = (
  env: KubernetesRuntimeEnvLike,
): KubernetesRuntimeConfig | undefined => {
  if (env.SEALANT_K8S_NAMESPACE === undefined) {
    return undefined;
  }
  const missing = (key: string): never => {
    throw new KubernetesRuntimeConfigError(
      `${key} must be set when SEALANT_K8S_NAMESPACE is configured.`,
    );
  };
  const candidate = {
    namespace: env.SEALANT_K8S_NAMESPACE,
    ...(env.SEALANT_K8S_WORKSPACE_SERVICE_ACCOUNT === undefined
      ? {}
      : { workspaceServiceAccount: env.SEALANT_K8S_WORKSPACE_SERVICE_ACCOUNT }),
    ...(env.SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS === undefined
      ? {}
      : {
          allowedWorkspaceServiceAccounts: env.SEALANT_K8S_ALLOWED_WORKSPACE_SERVICE_ACCOUNTS.split(
            ",",
          )
            .map((name) => name.trim())
            .filter((name) => name.length > 0),
        }),
    volumeMappings: parseMappings(
      env.SEALANT_K8S_VOLUME_MAPPINGS ?? missing("SEALANT_K8S_VOLUME_MAPPINGS"),
    ),
    ...(env.SEALANT_K8S_CONTROL_PORT === undefined
      ? {}
      : { controlPort: env.SEALANT_K8S_CONTROL_PORT }),
    ...(env.SEALANT_K8S_IMAGE_PULL_SECRET === undefined
      ? {}
      : { imagePullSecret: env.SEALANT_K8S_IMAGE_PULL_SECRET }),
    ...(env.SEALANT_K8S_WORKSPACE_PRIORITY_CLASS === undefined
      ? {}
      : { workspacePriorityClass: env.SEALANT_K8S_WORKSPACE_PRIORITY_CLASS }),
    ...(env.SEALANT_K8S_HOT_POOL_PRIORITY_CLASS === undefined
      ? {}
      : { hotPoolPriorityClass: env.SEALANT_K8S_HOT_POOL_PRIORITY_CLASS }),
    resources: {
      requests: {
        cpu: env.SEALANT_K8S_DEFAULT_CPU_REQUEST ?? "500m",
        memory: env.SEALANT_K8S_DEFAULT_MEMORY_REQUEST ?? "1Gi",
      },
      limits: {
        cpu: env.SEALANT_K8S_DEFAULT_CPU_LIMIT ?? "4",
        memory: env.SEALANT_K8S_DEFAULT_MEMORY_LIMIT ?? "8Gi",
      },
    },
    certManagerIssuer: {
      name: env.SEALANT_K8S_CERT_ISSUER_NAME ?? missing("SEALANT_K8S_CERT_ISSUER_NAME"),
      ...(env.SEALANT_K8S_CERT_ISSUER_KIND === undefined
        ? {}
        : { kind: env.SEALANT_K8S_CERT_ISSUER_KIND }),
    },
    ...(env.SEALANT_K8S_GVISOR_RUNTIME_CLASS === undefined
      ? {}
      : { gvisorRuntimeClass: env.SEALANT_K8S_GVISOR_RUNTIME_CLASS }),
    ...(env.SEALANT_K8S_STAGING_LOGICAL_ROOT === undefined
      ? {}
      : {
          staging: {
            logicalRoot: env.SEALANT_K8S_STAGING_LOGICAL_ROOT,
            mountPath: env.SEALANT_K8S_STAGING_MOUNT_PATH ?? env.SEALANT_K8S_STAGING_LOGICAL_ROOT,
          },
        }),
    ...(env.SEALANT_K8S_READINESS_TIMEOUT_MS === undefined
      ? {}
      : { readinessTimeoutMs: env.SEALANT_K8S_READINESS_TIMEOUT_MS }),
    ...(env.SEALANT_K8S_TERMINATION_GRACE_SECONDS === undefined
      ? {}
      : { terminationGracePeriodSeconds: env.SEALANT_K8S_TERMINATION_GRACE_SECONDS }),
    ...(env.SEALANT_K8S_CAPTURE_TERMINATION_GRACE_SECONDS === undefined
      ? {}
      : {
          captureTerminationGracePeriodSeconds: env.SEALANT_K8S_CAPTURE_TERMINATION_GRACE_SECONDS,
        }),
    ...(env.SEALANT_K8S_TOPOLOGY_SPREAD === undefined
      ? {}
      : { topologySpread: env.SEALANT_K8S_TOPOLOGY_SPREAD }),
    ...(env.SEALANT_K8S_WORKSPACE_NODE_SELECTOR === undefined
      ? {}
      : {
          nodeSelector: parseJsonObject(
            "SEALANT_K8S_WORKSPACE_NODE_SELECTOR",
            env.SEALANT_K8S_WORKSPACE_NODE_SELECTOR,
          ),
        }),
    ...(env.SEALANT_K8S_KUBECONFIG === undefined
      ? {}
      : { kubeconfigPath: env.SEALANT_K8S_KUBECONFIG }),
    docker: {
      ...(env.SEALANT_K8S_DOCKER_ENABLED === undefined
        ? {}
        : { enabled: env.SEALANT_K8S_DOCKER_ENABLED }),
      ...(env.SEALANT_K8S_DOCKER_IMAGE === undefined
        ? {}
        : { image: env.SEALANT_K8S_DOCKER_IMAGE }),
      ...(env.SEALANT_K8S_DOCKER_GRAPH_SIZE === undefined
        ? {}
        : { graphSize: env.SEALANT_K8S_DOCKER_GRAPH_SIZE }),
      ...(env.SEALANT_DOCKER_REGISTRY_MIRRORS === undefined
        ? {}
        : { registryMirrors: registryMirrorsOf(env.SEALANT_DOCKER_REGISTRY_MIRRORS) }),
      ...(env.SEALANT_K8S_DOCKER_CPU_REQUEST === undefined &&
      env.SEALANT_K8S_DOCKER_MEMORY_REQUEST === undefined &&
      env.SEALANT_K8S_DOCKER_CPU_LIMIT === undefined &&
      env.SEALANT_K8S_DOCKER_MEMORY_LIMIT === undefined
        ? {}
        : {
            resources: {
              requests: {
                cpu: env.SEALANT_K8S_DOCKER_CPU_REQUEST ?? "100m",
                memory: env.SEALANT_K8S_DOCKER_MEMORY_REQUEST ?? "256Mi",
              },
              limits: {
                cpu: env.SEALANT_K8S_DOCKER_CPU_LIMIT ?? "2",
                memory: env.SEALANT_K8S_DOCKER_MEMORY_LIMIT ?? "2Gi",
              },
            },
          }),
    },
  };
  const parsed = Schema.decodeUnknownResult(kubernetesRuntimeConfigSchema)(candidate);
  if (Result.isFailure(parsed)) {
    throw new KubernetesRuntimeConfigError(
      `Kubernetes runtime configuration is invalid: ${schemaIssues(parsed.failure)
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  const config = {
    ...parsed.success,
    imagePlatform: kubernetesImagePlatform(
      env.SEALANT_WORKSPACE_IMAGE_PLATFORM,
      parsed.success.nodeSelector,
    ),
  };
  if (
    config.staging !== undefined &&
    !config.volumeMappings.some((mapping) => mapping.logicalRoot === config.staging?.logicalRoot)
  ) {
    throw new KubernetesRuntimeConfigError(
      `SEALANT_K8S_STAGING_LOGICAL_ROOT '${config.staging.logicalRoot}' must also appear in SEALANT_K8S_VOLUME_MAPPINGS so workspace Pods can mount it.`,
    );
  }
  return config;
};
