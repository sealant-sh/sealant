import {
  bundledRelease,
  describeSetting,
  makeProcessErrors,
  observabilitySettingFromEnv,
} from "@sealant/observability";
import { targetDerivationOptionsFromEnv } from "@sealant/workspaces";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { createPrincipalResolver } from "./principal-resolver.js";
import { env } from "./runtime-env.js";

// Entry point responsibilities:
// 1) Load/validate configuration and key material.
// 2) Start SSH gateway listener.
// 3) Handle process shutdown cleanly.

// Load the static gateway allowlist once at startup (no hot-reload; deterministic per process
// start). This is the operator break-glass path — user keys resolve dynamically via the API, so
// an empty (or missing) file is a valid configuration now.
const allowedClientKeys = parseAuthorizedKeys(env.SSH_GATEWAY_ALLOWED_KEYS);

if (allowedClientKeys.length === 0) {
  console.warn("[ssh-gateway] static allowlist is empty; relying on API key lookup only.");
}

// DB-registered keys (ssh_keys table) resolve per connection through the API — a newly added key
// works immediately, no gateway restart.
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

const main = async () => {
  // Errors at the gateway's boundaries go to Sentry when SENTRY_DSN is set, redacted.
  const observability = makeProcessErrors(
    observabilitySettingFromEnv(process.env, {
      serviceName: "sealant-ssh-gateway",
      buildRelease: bundledRelease(),
    }),
  );
  console.log(`[ssh-gateway] ${describeSetting(observability.setting)}`);

  // Start the SSH server with fully-resolved config values from env.ts.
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
