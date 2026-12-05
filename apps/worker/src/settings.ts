/**
 * The worker's settings and credential cipher, read once when the worker's layer is built.
 *
 * The settings are read through `Config` (`workerEnvConfig`: the worker's schema, defaults and
 * cross-field rules included), so they come from the current `ConfigProvider` and a test gives its
 * own. A value the schema refuses fails the build with {@link WorkerConfigError}, which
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
import { type WorkerEnv, workerEnvConfig } from "@sealant/validators/env";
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

export const make: Effect.Effect<WorkerEnv, WorkerConfigError> = workerEnvConfig.pipe(
  Effect.mapError((error) => new WorkerConfigError({ message: error.message })),
);

export const layer: Layer.Layer<WorkerSettings, WorkerConfigError> = Layer.effect(
  WorkerSettings,
  make,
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
