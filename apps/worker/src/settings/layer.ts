import {
  CredentialCipher,
  type CredentialCipherError,
  CredentialCipherLayer,
} from "@sealant/credentials";
import { type WorkerEnv, workerEnvConfig } from "@sealant/validators/env";
import { Config, Effect, Layer, Option, Redacted } from "effect";

import { WorkerConfigError, WorkerCredentialCipher, WorkerSettings } from "./service.js";

export const make: Effect.Effect<WorkerEnv, WorkerConfigError> = workerEnvConfig.pipe(
  Effect.mapError((error) => new WorkerConfigError({ message: error.message })),
);

export const layer: Layer.Layer<WorkerSettings, WorkerConfigError> = Layer.effect(
  WorkerSettings,
  make,
);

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
        CredentialCipherLayer.layerUnconfigured,
      );
    }
    // One cipher, both faces: the repositories yield `CredentialCipher`, the worker the option.
    const cipher = CredentialCipherLayer.layerFromOptions({
      key: Redacted.value(key.value).trim(),
    });
    return Layer.merge(
      cipher,
      Layer.effect(WorkerCredentialCipher, Effect.map(CredentialCipher, Option.some)).pipe(
        Layer.provide(cipher),
      ),
    );
  }),
);
