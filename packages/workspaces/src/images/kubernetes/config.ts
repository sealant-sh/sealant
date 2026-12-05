import { NonEmpty, StrictStruct, TrimmedNonEmpty, schemaIssues } from "@sealant/validators/schema";
/**
 * Configuration for the BuildKit-Job image builder. Separate from the runtime adapter's config:
 * builds may live in another namespace, with their own ServiceAccount and budget, and an operator
 * may run Kubernetes workspaces with an external build service later without touching this.
 */
import { Effect, Result, Schema } from "effect";

const dnsLabel = TrimmedNonEmpty.check(
  Schema.isMaxLength(63),
  Schema.isPattern(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/, { message: "must be a DNS-1123 label" }),
);
const dnsSubdomain = TrimmedNonEmpty.check(
  Schema.isMaxLength(253),
  Schema.isPattern(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/, {
    message: "must be a DNS-1123 subdomain",
  }),
);
const quantity = Schema.Trim.check(
  Schema.isPattern(/^[0-9]+(\.[0-9]+)?(m|k|M|G|T|P|E|Ki|Mi|Gi|Ti|Pi|Ei)?$/, {
    message: "must be a Kubernetes quantity",
  }),
);

export const DEFAULT_BUILDKIT_IMAGE = "moby/buildkit:v0.20.2-rootless";

export const kubernetesBuildConfigSchema = StrictStruct({
  namespace: dnsLabel,
  serviceAccount: dnsSubdomain.pipe(Schema.withDecodingDefault(Effect.succeed("sealant-build"))),
  /** Rootless BuildKit image. Pin it; builds run with the privileges this image needs. */
  buildkitImage: TrimmedNonEmpty.pipe(
    Schema.withDecodingDefault(Effect.succeed(DEFAULT_BUILDKIT_IMAGE)),
  ),
  /** Registry the Job pushes to (`host[:port]`), same value the worker's registry client uses. */
  pushRegistry: TrimmedNonEmpty,
  /** True for an in-cluster plain-HTTP registry (the self-host zot default). */
  registryInsecure: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  registryCredentials: Schema.optional(StrictStruct({ username: NonEmpty, password: NonEmpty })),
  resources: StrictStruct({
    requests: StrictStruct({ cpu: quantity, memory: quantity }),
    limits: StrictStruct({ cpu: quantity, memory: quantity }),
  }),
  /** How long a Job may run before it is failed and cleaned up. */
  timeoutMs: Schema.Int.check(Schema.isGreaterThanOrEqualTo(60_000)).pipe(
    Schema.withDecodingDefault(Effect.succeed(30 * 60_000)),
  ),
  /** `ttlSecondsAfterFinished` — how long finished Jobs (and their logs) stay for inspection. */
  ttlSecondsAfterFinished: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
    Schema.withDecodingDefault(Effect.succeed(3600)),
  ),
  imagePullSecret: Schema.optional(dnsSubdomain),
  /** Development/test only: kubeconfig instead of in-cluster configuration. */
  kubeconfigPath: Schema.optional(TrimmedNonEmpty),
  managedBy: dnsLabel.pipe(Schema.withDecodingDefault(Effect.succeed("sealant"))),
});

export type KubernetesBuildConfig = typeof kubernetesBuildConfigSchema.Type;

export interface KubernetesBuildEnvLike {
  readonly SEALANT_K8S_NAMESPACE?: string | undefined;
  readonly SEALANT_K8S_BUILD_NAMESPACE?: string | undefined;
  readonly SEALANT_K8S_BUILD_SERVICE_ACCOUNT?: string | undefined;
  readonly SEALANT_K8S_BUILDKIT_IMAGE?: string | undefined;
  readonly SEALANT_K8S_BUILD_CPU_REQUEST?: string | undefined;
  readonly SEALANT_K8S_BUILD_MEMORY_REQUEST?: string | undefined;
  readonly SEALANT_K8S_BUILD_CPU_LIMIT?: string | undefined;
  readonly SEALANT_K8S_BUILD_MEMORY_LIMIT?: string | undefined;
  readonly SEALANT_K8S_BUILD_TIMEOUT_MS?: number | undefined;
  readonly SEALANT_K8S_BUILD_TTL_SECONDS?: number | undefined;
  readonly SEALANT_K8S_REGISTRY_INSECURE?: boolean | undefined;
  readonly SEALANT_K8S_IMAGE_PULL_SECRET?: string | undefined;
  readonly SEALANT_K8S_KUBECONFIG?: string | undefined;
  /** Required for Kubernetes builds: BuildKit pushes to a registry, never to a local Engine. */
  readonly REGISTRY_PUSH_REGISTRY?: string | undefined;
  readonly REGISTRY_USERNAME?: string | undefined;
  readonly REGISTRY_PASSWORD?: string | undefined;
}

export class KubernetesBuildConfigError extends Error {
  override readonly name = "KubernetesBuildConfigError";
}

/** Undefined unless the worker is configured for Kubernetes (`SEALANT_K8S_NAMESPACE`). */
export const kubernetesBuildConfigFromEnv = (
  env: KubernetesBuildEnvLike,
): KubernetesBuildConfig | undefined => {
  const namespace = env.SEALANT_K8S_BUILD_NAMESPACE ?? env.SEALANT_K8S_NAMESPACE;
  if (namespace === undefined) {
    return undefined;
  }
  if (env.REGISTRY_PUSH_REGISTRY === undefined) {
    throw new KubernetesBuildConfigError(
      "Kubernetes builds push to an OCI registry: set REGISTRY_BASE_URL and REGISTRY_PUSH_REGISTRY (the local Docker Engine store only serves single-host installs).",
    );
  }
  const parsed = Schema.decodeUnknownResult(kubernetesBuildConfigSchema)({
    namespace,
    ...(env.SEALANT_K8S_BUILD_SERVICE_ACCOUNT === undefined
      ? {}
      : { serviceAccount: env.SEALANT_K8S_BUILD_SERVICE_ACCOUNT }),
    ...(env.SEALANT_K8S_BUILDKIT_IMAGE === undefined
      ? {}
      : { buildkitImage: env.SEALANT_K8S_BUILDKIT_IMAGE }),
    pushRegistry: env.REGISTRY_PUSH_REGISTRY,
    ...(env.SEALANT_K8S_REGISTRY_INSECURE === undefined
      ? {}
      : { registryInsecure: env.SEALANT_K8S_REGISTRY_INSECURE }),
    ...(env.REGISTRY_USERNAME !== undefined && env.REGISTRY_PASSWORD !== undefined
      ? {
          registryCredentials: { username: env.REGISTRY_USERNAME, password: env.REGISTRY_PASSWORD },
        }
      : {}),
    resources: {
      requests: {
        cpu: env.SEALANT_K8S_BUILD_CPU_REQUEST ?? "1",
        memory: env.SEALANT_K8S_BUILD_MEMORY_REQUEST ?? "2Gi",
      },
      limits: {
        cpu: env.SEALANT_K8S_BUILD_CPU_LIMIT ?? "4",
        memory: env.SEALANT_K8S_BUILD_MEMORY_LIMIT ?? "8Gi",
      },
    },
    ...(env.SEALANT_K8S_BUILD_TIMEOUT_MS === undefined
      ? {}
      : { timeoutMs: env.SEALANT_K8S_BUILD_TIMEOUT_MS }),
    ...(env.SEALANT_K8S_BUILD_TTL_SECONDS === undefined
      ? {}
      : { ttlSecondsAfterFinished: env.SEALANT_K8S_BUILD_TTL_SECONDS }),
    ...(env.SEALANT_K8S_IMAGE_PULL_SECRET === undefined
      ? {}
      : { imagePullSecret: env.SEALANT_K8S_IMAGE_PULL_SECRET }),
    ...(env.SEALANT_K8S_KUBECONFIG === undefined
      ? {}
      : { kubeconfigPath: env.SEALANT_K8S_KUBECONFIG }),
  });
  if (Result.isFailure(parsed)) {
    throw new KubernetesBuildConfigError(
      `Kubernetes build configuration is invalid: ${schemaIssues(parsed.failure)
        .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
        .join("; ")}`,
    );
  }
  return parsed.success;
};
