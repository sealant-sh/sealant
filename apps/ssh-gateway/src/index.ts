import {
  bundledRelease,
  describeSetting,
  makeProcessErrors,
  observabilitySettingConfig,
} from "@sealant/observability";
import { sshGatewayEnvConfig, sshGatewayHostKeyEnvConfig } from "@sealant/validators/env";
import { targetDerivationOptionsFromEnv } from "@sealant/workspaces";
import { Cause, Effect, Exit, Schema } from "effect";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { ensureSshGatewayHostKey } from "./host-key.js";
import { createPrincipalResolver } from "./principal-resolver.js";

// Entry point responsibilities:
// 1) Load/validate configuration and key material.
// 2) Start SSH gateway listener.
// 3) Handle process shutdown cleanly.

/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

/** The gateway's first-boot host key could not be written. */
class HostKeyProvisionError extends Schema.TaggedError<HostKeyProvisionError>()(
  "HostKeyProvisionError",
  { message: Schema.String },
) {}

/**
 * The gateway's settings, read through `Config` from the environment when the process starts,
 * never at import. Opt-in first-boot host key generation runs first: reading the settings reads
 * the key file and refuses to start without it.
 */
const loadSettings = Effect.gen(function* () {
  const hostKey = yield* sshGatewayHostKeyEnvConfig;
  yield* Effect.try({
    try: () => ensureSshGatewayHostKey(hostKey),
    catch: (cause) =>
      new HostKeyProvisionError({
        message: `the host key could not be provisioned: ${cause instanceof Error ? cause.message : String(cause)}`,
      }),
  });
  return {
    env: yield* sshGatewayEnvConfig,
    observability: yield* observabilitySettingConfig({
      serviceName: "sealant-ssh-gateway",
      buildRelease: bundledRelease(),
    }),
  };
});

const main = async () => {
  const loaded = await Effect.runPromiseExit(loadSettings);
  if (Exit.isFailure(loaded)) {
    console.error(`[ssh-gateway] refused to start: ${Cause.pretty(loaded.cause)}`);
    process.exit(EX_CONFIG);
  }
  const { env } = loaded.value;

  // Load the static gateway allowlist once at startup (no hot-reload; deterministic per process
  // start). This is the operator break-glass path — user keys resolve dynamically via the API, so
  // an empty (or missing) file is a valid configuration now.
  const allowedClientKeys = parseAuthorizedKeys(env.SSH_GATEWAY_ALLOWED_KEYS);

  if (allowedClientKeys.length === 0) {
    console.warn("[ssh-gateway] static allowlist is empty; relying on API key lookup only.");
  }

  // DB-registered keys (ssh_keys table) resolve per connection through the API — a newly added
  // key works immediately, no gateway restart.
  const lookupPrincipal = createPrincipalResolver({
    apiBaseUrl: env.CORE_API_BASE_URL,
    gatewayToken: env.WORKSPACE_SSH_GATEWAY_TOKEN,
  });

  console.log("[ssh-gateway] starting", {
    host: env.SSH_GATEWAY_HOST,
    port: env.SSH_GATEWAY_PORT,
    coreApiBaseUrl: env.CORE_API_BASE_URL,
    usernamePrefix: env.SSH_GATEWAY_WORKSPACE_USERNAME_PREFIX,
    allowedClientKeys: allowedClientKeys.length,
  });

  // Errors at the gateway's boundaries go to Sentry when SENTRY_DSN is set, redacted.
  const observability = makeProcessErrors(loaded.value.observability);
  console.log(`[ssh-gateway] ${describeSetting(observability.setting)}`);

  // Start the SSH server with the fully-resolved settings.
  const runtime = await startSshGatewayServer({
    host: env.SSH_GATEWAY_HOST,
    port: env.SSH_GATEWAY_PORT,
    hostKey: env.SSH_GATEWAY_HOST_KEY,
    banner: env.SSH_GATEWAY_BANNER,
    allowedClientKeys,
    workspaceUsernamePrefix: env.SSH_GATEWAY_WORKSPACE_USERNAME_PREFIX,
    coreApiBaseUrl: env.CORE_API_BASE_URL,
    gatewayToken: env.WORKSPACE_SSH_GATEWAY_TOKEN,
    // Kubernetes runtimes need the gateway's client mTLS material; bridge-fronted runtimes its
    // bearer token. One shared derivation with the worker and API.
    controlTargetOptions: targetDerivationOptionsFromEnv(env),
    lookupPrincipal,
    limits: {
      loginGraceMs: env.SSH_GATEWAY_LOGIN_GRACE_SECONDS * 1000,
      maxAuthTries: env.SSH_GATEWAY_MAX_AUTH_TRIES,
      maxStartups: env.SSH_GATEWAY_MAX_STARTUPS,
      perSourceMaxStartups: env.SSH_GATEWAY_PER_SOURCE_MAX_STARTUPS,
      perSourceKeyLookupsPerMinute: env.SSH_GATEWAY_PER_SOURCE_KEY_LOOKUPS_PER_MINUTE,
    },
    keyRecheckIntervalMs: env.SSH_GATEWAY_KEY_RECHECK_SECONDS * 1000,
    captureError: observability.captureError,
  }).catch(async (error: unknown) => {
    // A gateway that cannot listen is down: report it before the process dies of it.
    observability.captureError(error, { tags: { "sealant.boundary": "ssh.start" } });
    await observability.shutdown();
    throw error;
  });

  const shutdown = async () => {
    // Graceful stop lets existing channels close cleanly.
    await runtime.stop();
    await observability.shutdown();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    // Ctrl+C in dev.
    void shutdown();
  });

  process.on("SIGTERM", () => {
    // Container stop in docker/k8s.
    void shutdown();
  });
};

void main();
