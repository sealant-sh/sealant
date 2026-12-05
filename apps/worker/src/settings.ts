/**
 * The worker's settings and credential cipher, read once when the worker's layer is built.
 *
 * The environment is validated by the worker's schema (`parseWorkerEnv`, defaults and cross-field
 * rules included); a value it refuses fails the build with {@link WorkerConfigError}, which
 * `NodeRuntime.runMain` turns into exit code 78 (EX_CONFIG) instead of a retry loop that keeps a
 * misconfigured Pod looking Running.
 */
import {
  CredentialCipher,
  type CredentialCipherError,
  CredentialCipherUnconfigured,
  credentialCipherLayer,
  type CredentialCipherService,
} from "@sealant/credentials";
import { parseWorkerEnv, type WorkerEnv } from "@sealant/validators/env";
import { Config, Context, Effect, Layer, Option, Redacted, Runtime, Schema } from "effect";

/** EX_CONFIG from sysexits(3): the process was started with configuration it refuses. */
const EX_CONFIG = 78;

export class WorkerConfigError extends Schema.TaggedError<WorkerConfigError>()(
  "WorkerConfigError",
  { message: Schema.String },
) {
  readonly [Runtime.errorExitCode] = EX_CONFIG;
}

export class WorkerSettings extends Context.Service<WorkerSettings, WorkerEnv>()(
  "@sealant/worker/settings/WorkerSettings",
) {}

const parse = Effect.gen(function* () {
  const env = yield* Effect.try({
    try: () => parseWorkerEnv(process.env),
    catch: (cause) =>
      new WorkerConfigError({ message: cause instanceof Error ? cause.message : String(cause) }),
  });
  // A silent stretch shorter than the stall bound is a build that is still alive: the bound must
  // fall inside the build's overall bound, or the build is stopped as too long before it could ever
  // be found stalled.
  if (env.WORKSPACE_IMAGE_BUILD_STALL_MS >= env.WORKSPACE_IMAGE_BUILD_MAX_MS) {
    return yield* new WorkerConfigError({
      message: `WORKSPACE_IMAGE_BUILD_STALL_MS (${String(env.WORKSPACE_IMAGE_BUILD_STALL_MS)}) must be shorter than WORKSPACE_IMAGE_BUILD_MAX_MS (${String(env.WORKSPACE_IMAGE_BUILD_MAX_MS)}).`,
    });
  }
  return env;
});

export const layer: Layer.Layer<WorkerSettings, WorkerConfigError> = Layer.effect(
  WorkerSettings,
  parse,
);

/**
 * The connected-account cipher, when `SEALANT_CREDENTIALS_KEY` is set. Absent, launches without
 * credential refs are unaffected and the sweeps that need it (refreshers, egress leases) do not
 * run; launches with refs fail inside the job pipeline with a typed misconfiguration error.
 */
export class WorkerCredentialCipher extends Context.Service<
  WorkerCredentialCipher,
  Option.Option<CredentialCipherService>
>()("@sealant/worker/settings/WorkerCredentialCipher") {}

/**
 * Both faces of the cipher: {@link WorkerCredentialCipher} for the worker's own choices, and
 * `CredentialCipher` (refusing every call when no key is set) for the repositories that seal.
 */
export const layerCipher: Layer.Layer<
  WorkerCredentialCipher | CredentialCipher,
  Config.ConfigError | CredentialCipherError
> = Layer.unwrap(
  Effect.gen(function* () {
    const key = yield* Config.option(Config.Redacted("SEALANT_CREDENTIALS_KEY"));
    if (Option.isNone(key)) {
      return Layer.merge(
        Layer.succeed(WorkerCredentialCipher, Option.none()),
        CredentialCipherUnconfigured,
      );
    }
    // One cipher, both faces: the repositories yield `CredentialCipher`, the worker the option.
    const cipher = credentialCipherLayer({ key: Redacted.value(key.value).trim() });
    return Layer.merge(
      cipher,
      Layer.effect(WorkerCredentialCipher, Effect.map(CredentialCipher, Option.some)).pipe(
        Layer.provide(cipher),
      ),
    );
  }),
);
