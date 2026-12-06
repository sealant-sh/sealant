/**
 * The SSH gateway's composition root: the one layer `index.ts` launches. Its settings are read when
 * the layer builds, never at import; refused configuration or host key material fails the build
 * with `SshGatewayConfigError` (exit code 78).
 *
 * The gateway's connections are ssh2 callbacks, so the server itself is Promise code. The layer
 * owns its lifecycle: building it starts listening, and releasing it (SIGINT or SIGTERM interrupt
 * `runMain`'s fiber) stops accepting, lets open connections finish, then flushes the error capture
 * last, so a failure during shutdown is still reported.
 */
import {
  bundledRelease,
  captureServices,
  describeSetting,
  makeProcessErrors,
  observabilitySettingConfig,
  type ObservabilitySetting,
  type ProcessErrors,
} from "@sealant/observability";
import {
  type HydratedSshGatewayEnv,
  sshGatewayEnvConfig,
  sshGatewayHostKeyEnvConfig,
} from "@sealant/validators/env";
import {
  microvmEndpointTokensFromEnv,
  type PrepareRunner,
  targetDerivationOptionsFromEnv,
} from "@sealant/workspaces";
import { type Config, Effect, Layer, Runtime, Schema, type Scope } from "effect";

import { parseAuthorizedKeys } from "./authorized-keys.js";
import { startSshGatewayServer } from "./gateway-server.js";
import { ensureSshGatewayHostKey } from "./host-key.js";
import { createPrincipalResolver } from "./principal-resolver.js";

/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

/** The gateway refused its settings or could not provision its host key. Exits 78. */
export class SshGatewayConfigError extends Schema.TaggedError<SshGatewayConfigError>()(
  "SshGatewayConfigError",
  { message: Schema.String, cause: Schema.Defect() },
) {
  readonly [Runtime.errorExitCode] = EX_CONFIG;
}

/** The gateway could not start listening (the port is taken, the host cannot be bound). */
export class SshGatewayListenError extends Schema.TaggedError<SshGatewayListenError>()(
  "SshGatewayListenError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

/** The server's stop failed; reported at shutdown, never raised. */
class SshGatewayStopError extends Schema.TaggedError<SshGatewayStopError>()("SshGatewayStopError", {
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * How long the server's release waits for its stop: past its own graces (10 s for open
 * connections, then 10 s for their runs) with room to spare.
 */
const STOP_BOUND = "30 seconds";

/** Why the gateway did not start; each is reported once and exits the process non-zero. */
export type SshGatewayStartupError = SshGatewayConfigError | SshGatewayListenError;

const messageOf = (cause: unknown): string =>
  cause instanceof Error ? cause.message : String(cause);

/**
 * The gateway's settings, read through `Config`. Opt-in first-boot host key generation runs first:
 * reading the settings reads the key file and refuses to start without it.
 */
const settings = Effect.gen(function* () {
  const hostKey = yield* sshGatewayHostKeyEnvConfig;
  yield* Effect.try({
    try: () => ensureSshGatewayHostKey(hostKey),
    catch: (cause) =>
      new SshGatewayConfigError({
        message: `the host key could not be provisioned: ${messageOf(cause)}`,
        cause,
      }),
  });
  return {
    env: yield* sshGatewayEnvConfig,
    observability: yield* observabilitySettingConfig({
      serviceName: "sealant-ssh-gateway",
      buildRelease: bundledRelease(),
    }),
  };
}).pipe(
  Effect.catchTag("ConfigError", (cause: Config.ConfigError) =>
    Effect.fail(
      new SshGatewayConfigError({
        message: `refused its settings: ${cause.message}`,
        cause,
      }),
    ),
  ),
);

/**
 * The error capture for the gateway's Promise boundaries, flushed (bounded) when the layer is
 * released, after the server has stopped.
 */
const processErrors = (
  setting: ObservabilitySetting,
): Effect.Effect<ProcessErrors, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => makeProcessErrors(setting)),
    (errors) => Effect.promise(() => errors.shutdown()),
  );

const listen = (
  env: HydratedSshGatewayEnv,
  errors: ProcessErrors,
): Effect.Effect<void, SshGatewayListenError, Scope.Scope> =>
  Effect.gen(function* () {
    // Load the static gateway allowlist once at startup (no hot-reload; deterministic per process
    // start). This is the operator break-glass path — user keys resolve dynamically via the API,
    // so an empty (or missing) file is a valid configuration.
    const allowedClientKeys = parseAuthorizedKeys(env.SSH_GATEWAY_ALLOWED_KEYS);
    if (allowedClientKeys.length === 0) {
      yield* Effect.logWarning(
        "SSH gateway static allowlist is empty; relying on API key lookup only.",
      );
    }

    // DB-registered keys (ssh_keys table) resolve per connection through the API: a newly added
    // key works immediately, no gateway restart.
    // One endpoint-token store for every MicroVM connection this process opens.
    const microvmTokens = yield* microvmEndpointTokensFromEnv(env);
    const lookupPrincipal = createPrincipalResolver({
      apiBaseUrl: env.CORE_API_BASE_URL,
      gatewayToken: env.WORKSPACE_SSH_GATEWAY_TOKEN,
    });

    yield* Effect.logInfo("SSH gateway starting").pipe(
      Effect.annotateLogs({
        host: env.SSH_GATEWAY_HOST,
        port: env.SSH_GATEWAY_PORT,
        coreApiBaseUrl: env.CORE_API_BASE_URL,
        usernamePrefix: env.SSH_GATEWAY_WORKSPACE_USERNAME_PREFIX,
        allowedClientKeys: allowedClientKeys.length,
      }),
    );

    // The server's ssh2 callbacks are Promise code; what they run as effects (a control target's
    // `prepare`) runs on these services, under the gateway's logger and tracer, but not in this
    // layer's scope, span or log annotations (`captureServices`).
    const context = yield* captureServices<never>();
    const runPrepare: PrepareRunner = (effect, signal) =>
      Effect.runPromiseWith(context)(effect, { signal });

    // Stopping waits for open connections and their runs, so it stays uninterruptible.
    yield* Effect.acquireRelease(
      Effect.tryPromise({
        try: () =>
          startSshGatewayServer({
            host: env.SSH_GATEWAY_HOST,
            port: env.SSH_GATEWAY_PORT,
            hostKey: env.SSH_GATEWAY_HOST_KEY,
            banner: env.SSH_GATEWAY_BANNER,
            allowedClientKeys,
            workspaceUsernamePrefix: env.SSH_GATEWAY_WORKSPACE_USERNAME_PREFIX,
            coreApiBaseUrl: env.CORE_API_BASE_URL,
            gatewayToken: env.WORKSPACE_SSH_GATEWAY_TOKEN,
            // Kubernetes runtimes need the gateway's client mTLS material; bridge-fronted runtimes
            // its bearer token. One shared derivation with the worker and API.
            controlTargetOptions: targetDerivationOptionsFromEnv(env, microvmTokens),
            runPrepare,
            lookupPrincipal,
            limits: {
              loginGraceMs: env.SSH_GATEWAY_LOGIN_GRACE_SECONDS * 1000,
              maxAuthTries: env.SSH_GATEWAY_MAX_AUTH_TRIES,
              maxStartups: env.SSH_GATEWAY_MAX_STARTUPS,
              perSourceMaxStartups: env.SSH_GATEWAY_PER_SOURCE_MAX_STARTUPS,
              perSourceKeyLookupsPerMinute: env.SSH_GATEWAY_PER_SOURCE_KEY_LOOKUPS_PER_MINUTE,
            },
            keyRecheckIntervalMs: env.SSH_GATEWAY_KEY_RECHECK_SECONDS * 1000,
            captureError: errors.captureError,
          }),
        catch: (cause) => {
          // A gateway that cannot listen is down: report it before the process dies of it.
          errors.captureError(cause, {
            tags: { "sealant.boundary": "ssh.start" },
          });
          return new SshGatewayListenError({
            message: `could not listen on ${env.SSH_GATEWAY_HOST}:${String(env.SSH_GATEWAY_PORT)}: ${messageOf(cause)}`,
            cause,
          });
        },
      }),
      (server) =>
        Effect.logInfo("SSH gateway stopping").pipe(
          Effect.andThen(
            Effect.tryPromise({
              try: () => server.stop(),
              catch: (cause) =>
                new SshGatewayStopError({
                  message: `the SSH gateway did not stop cleanly: ${messageOf(cause)}`,
                  cause,
                }),
            }).pipe(
              // The server's own graces bound its stop; this bounds it whatever they do, so a
              // connection that never ends cannot hold the process past its shutdown.
              Effect.timeoutOrElse({
                duration: STOP_BOUND,
                orElse: () =>
                  Effect.logWarning(
                    `SSH gateway did not stop within ${STOP_BOUND}; exiting without it.`,
                  ),
              }),
              Effect.catch((error) => Effect.logError("SSH gateway did not stop cleanly", error)),
            ),
          ),
        ),
    );
    yield* Effect.logInfo("SSH gateway listening");
  });

/** The gateway: settings, error capture and the SSH server, in one scope. */
export const SshGatewayLayer: Layer.Layer<never, SshGatewayStartupError> = Layer.effectDiscard(
  Effect.gen(function* () {
    const { env, observability } = yield* settings;
    const errors = yield* processErrors(observability);
    yield* Effect.logInfo(`SSH gateway ${describeSetting(errors.setting)}`);
    yield* listen(env, errors);
  }),
);
