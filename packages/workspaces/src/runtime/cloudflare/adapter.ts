import { Effect, Schema } from "effect";

/**
 * Cloudflare runtime adapter: `supports` / `launch` / `stop` against the bridge Worker's
 * authenticated HTTP API (deploy/cloudflare). Sandboxes can only be driven from inside a Worker,
 * so the bridge owns the Durable Object + sandbox lifecycle; this adapter is a thin, honest
 * client of it. The control channel comes back as a `wss://` endpoint the bridge proxies to
 * sealantd inside the sandbox, authenticated per-connection with the deployment's control bearer
 * token (`SEALANT_CONTROL_BEARER_TOKEN`, see `sealantd/target.ts`).
 */
import { CAPTURE_SOURCE_ONLY_ENV, captureOwnerMapEnv } from "../capture-source.js";
import { inlineDotfilesFromDir } from "../inline-dotfiles.js";
import {
  parseRuntimeAdapterLaunchInput,
  parseRuntimeAdapterStopInput,
  type RuntimeAdapter,
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterLaunchResult,
  type RuntimeAdapterStopInput,
  type RuntimeAdapterStopResult,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import {
  adapterFail,
  adapterSync,
  adapterTry,
  type RuntimeAdapterError,
  runtimeAdapterError,
} from "../runtime-call.js";
import {
  BRIDGE_CONTRACT_VERSION,
  bridgeErrorResponseSchema,
  bridgeLaunchResponseSchema,
  bridgeStopResponseSchema,
  type BridgeLaunchRequestInput,
  type BridgeStopMode,
} from "./bridge-contract.js";
import type { CloudflareRuntimeConfig } from "./config.js";

export interface CloudflareRuntimeAdapterOptions {
  readonly config: CloudflareRuntimeConfig;
  /** Test seam; defaults to global fetch. */
  readonly fetchImpl?: typeof fetch;
}

/** The support decision, pure. Exported for direct unit testing (mirrors `supportForKubernetes`). */
export const supportForCloudflare = (input: RuntimeAdapterSupportInput): RuntimeAdapterSupport => {
  const family = input.blueprint.target.runtime.family;
  if (family !== "auto" && family !== "cloudflare") {
    return {
      supported: false,
      reason: "unsupported-runtime",
      message: `The cloudflare adapter cannot serve runtime family '${family}'.`,
    };
  }
  if (input.blueprint.runtime.persistence !== "ephemeral") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The cloudflare adapter only supports ephemeral persistence.",
    };
  }
  if (!input.blueprint.runtime.network.outbound) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The cloudflare adapter cannot disable outbound network access for a sandbox.",
    };
  }
  if (input.blueprint.tooling.services?.docker?.enabled === true) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Workspace-scoped Docker (tooling.services.docker) is not available in Cloudflare sandboxes.",
    };
  }
  if (input.blueprint.runtime.ociRuntime === "runsc") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "ociRuntime 'runsc' is not selectable on Cloudflare; sandbox isolation is the platform's own.",
    };
  }
  if (input.blueprint.sources.workspace.kind === "mount") {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "A mount workspace source names a host path no Cloudflare sandbox can see; use a git source (the co-located store model does not extend to this runtime).",
    };
  }
  if (
    input.blueprint.runtime.envFrom.length > 0 ||
    input.blueprint.runtime.kubernetes.serviceAccountName !== undefined
  ) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Cluster env references (runtime.envFrom, kubernetes.serviceAccountName) resolve only on Kubernetes runtimes.",
    };
  }
  if (input.blueprint.sources.mounts.length > 0) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "Extra host mounts (sources.mounts) are not available in Cloudflare sandboxes.",
    };
  }
  if (
    input.blueprint.sources.workspace.kind === "capture" &&
    input.blueprint.sources.workspace.ownerMap !== undefined
  ) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "An owner map (a per-person executor) is not available in Cloudflare sandboxes: their images record no per-person capability.",
    };
  }
  if (input.blueprint.runtime.credentialsHome !== undefined) {
    return {
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "A credentialsHome (logins written into a person's home) is not available in Cloudflare sandboxes: the bridge writes files at $HOME only.",
    };
  }
  return { supported: true };
};

export class CloudflareRuntimeAdapter implements RuntimeAdapter {
  readonly id = "cloudflare" as const;

  readonly #config: CloudflareRuntimeConfig;
  readonly #fetch: typeof fetch;

  constructor(options: CloudflareRuntimeAdapterOptions) {
    this.#config = options.config;
    this.#fetch = options.fetchImpl ?? fetch;
  }

  supports(input: RuntimeAdapterSupportInput): RuntimeAdapterSupport {
    return supportForCloudflare(input);
  }

  readonly launch = (
    input: RuntimeAdapterLaunchInput,
  ): Effect.Effect<RuntimeAdapterLaunchResult, RuntimeAdapterError> => {
    const bridge = this.#bridge;
    const id = this.id;
    return Effect.gen(function* () {
      const parsed = yield* adapterSync(() => parseRuntimeAdapterLaunchInput(input));
      if (parsed.runId === undefined) {
        return yield* adapterFail(
          "The cloudflare adapter needs launch.runId: the bridge keys sandbox identity on the run so a redelivered launch adopts instead of duplicating.",
        );
      }
      const source = parsed.blueprint.sources.workspace;
      if (source.kind !== "git" && source.kind !== "capture") {
        // supports() already rejected mount sources; this guards direct launch calls.
        return yield* adapterFail(
          "The cloudflare adapter can only launch git or capture workspace sources.",
        );
      }
      if (source.kind === "capture" && source.transport !== undefined) {
        // A sandbox reaches the channel across the Internet: there is no private network to state,
        // and the bridge contract carries no CA bundle.
        return yield* adapterFail(
          "The cloudflare adapter dials the capture channel over https with the public roots; source.transport is not supported.",
        );
      }
      if (parsed.workspaceCloneAuth?.type === "file-ref") {
        return yield* adapterFail(
          "file-ref clone auth names a key file on the worker host; the cloudflare bridge only takes http-token auth.",
        );
      }

      const request: BridgeLaunchRequestInput = {
        version: BRIDGE_CONTRACT_VERSION,
        runId: parsed.runId,
        ...(parsed.workspaceId === undefined ? {} : { workspaceId: parsed.workspaceId }),
        ...(parsed.principalId === undefined ? {} : { principalId: parsed.principalId }),
        source:
          source.kind === "capture"
            ? // The token is already in `secretEnv` (sealed by the control plane as
              // SEALANT_CAPTURE_TOKEN); only the channel facts travel here.
              {
                kind: "capture",
                endpoint: source.endpoint,
                ...(source.worktreeId === undefined ? {} : { worktreeId: source.worktreeId }),
                ...(source.harnessHome === undefined ? {} : { harnessHome: source.harnessHome }),
              }
            : // No `kind` on the wire for git: the contract defaults it, and a bridge deployed
              // before the capture source (a strict v1 parser) keeps accepting this payload.
              {
                url: source.url,
                ...(source.ref === undefined ? {} : { ref: source.ref }),
                ...(parsed.workspaceCloneAuth?.type === "http-token"
                  ? {
                      auth: {
                        username: parsed.workspaceCloneAuth.username,
                        token: parsed.workspaceCloneAuth.token,
                      },
                    }
                  : {}),
              },
        image: parsed.publication.image,
        // Later wins, matching the docker adapter's -e ordering: blueprint env, then
        // worker-resolved platform env (must not be shadowed), then credential env.
        env: {
          ...Object.fromEntries(
            Object.entries(parsed.blueprint.runtime.env).filter(
              ([key]) => !CAPTURE_SOURCE_ONLY_ENV.has(key),
            ),
          ),
          ...parsed.platformEnv,
          ...parsed.credentialEnv,
          // Last, so nothing overrides it: always empty here (Cloudflare refuses a map), which
          // overrides an image `ENV` of the same name.
          ...Object.fromEntries(captureOwnerMapEnv(parsed.blueprint.sources.workspace)),
        },
        ...(parsed.secretEnv === undefined || Object.keys(parsed.secretEnv).length === 0
          ? {}
          : { secretEnv: parsed.secretEnv }),
        ...(parsed.credentialFiles === undefined || parsed.credentialFiles.length === 0
          ? {}
          : { credentialFiles: parsed.credentialFiles }),
        ...(yield* adapterTry(() => inlineDotfiles(parsed.dotfilesArchiveDir))),
      };

      const body = yield* bridge("POST", "/v1/workspaces", request, []).pipe(
        Effect.flatMap(decodeBridge(bridgeLaunchResponseSchema)),
      );
      return {
        adapter: id,
        resourceId: body.resourceId,
        reference: body.reference ?? body.resourceId,
        status: body.status,
        endpoint: body.controlEndpoint,
      };
    });
  };

  readonly stop = (
    input: RuntimeAdapterStopInput,
  ): Effect.Effect<RuntimeAdapterStopResult, RuntimeAdapterError> => {
    const bridge = this.#bridge;
    const id = this.id;
    return Effect.gen(function* () {
      const parsed = yield* adapterSync(() => parseRuntimeAdapterStopInput(input));
      // A planned stop is the route's default (SIGTERM, the daemon's flush window); fencing asks
      // the bridge to destroy the sandbox outright.
      const mode: BridgeStopMode = parsed.fence === true ? "fence" : "planned";
      const body = yield* bridge(
        "DELETE",
        `/v1/workspaces/${encodeURIComponent(parsed.resourceId)}${mode === "fence" ? "?mode=fence" : ""}`,
        undefined,
        // A sandbox the bridge no longer knows is a successful stop, same as a missing container.
        [404],
      );
      if (body === undefined) {
        return {
          adapter: id,
          resourceId: parsed.resourceId,
          outcome: "not-found" as const,
        };
      }
      const stopped = yield* decodeBridge(bridgeStopResponseSchema)(body);
      return {
        adapter: id,
        resourceId: parsed.resourceId,
        outcome: stopped.outcome,
      };
    });
  };

  /**
   * One bridge request, answering its JSON body. A status in `allowedStatuses` answers `undefined`
   * (no body is read); any other non-2xx fails with the bridge's own message. The request is
   * aborted when the calling fiber is interrupted.
   */
  readonly #bridge = (
    method: "POST" | "DELETE",
    route: string,
    body: unknown,
    allowedStatuses: readonly number[],
  ): Effect.Effect<unknown, RuntimeAdapterError> =>
    adapterTry(async (signal): Promise<unknown> => {
      const response = await this.#fetch(`${this.#config.bridgeUrl}${route}`, {
        method,
        headers: {
          authorization: `Bearer ${this.#config.bridgeToken}`,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
      if (allowedStatuses.includes(response.status)) return undefined;
      if (!response.ok) {
        const message = await response
          .json()
          .then((payload) => Schema.decodeUnknownSync(bridgeErrorResponseSchema)(payload).message)
          .catch(() => `the bridge answered ${response.status} with no readable message`);
        throw new Error(`cloudflare bridge ${method} ${route} failed: ${message}`);
      }
      return response.json();
    });
}

/** A bridge answer decoded with its contract's schema; a mismatch is the adapter's failure. */
const decodeBridge =
  <A, I>(schema: Schema.Codec<A, I>) =>
  (payload: unknown): Effect.Effect<A, RuntimeAdapterError> =>
    Schema.decodeUnknownEffect(schema)(payload).pipe(Effect.mapError(runtimeAdapterError));

/** Read the worker-staged dotfiles material and inline it (no shared filesystem to mount). */
const inlineDotfiles = async (
  dotfilesArchiveDir: string | undefined,
): Promise<Pick<BridgeLaunchRequestInput, "dotfiles">> => {
  const dotfiles = await inlineDotfilesFromDir(dotfilesArchiveDir, "the cloudflare bridge");
  return dotfiles === undefined
    ? {}
    : {
        dotfiles: {
          manifestJson: dotfiles.manifestJson,
          archives: [...dotfiles.archives],
        },
      };
};
