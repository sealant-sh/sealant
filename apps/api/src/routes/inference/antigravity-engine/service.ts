import { Context, Effect } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "../claude-engine/service.js";

export interface AntigravityInferenceStartInput {
  /**
   * A provisioned private home holding the login's token file (see `provisionAntigravityHome` in
   * @sealant/credentials). The engine writes the CLI's settings into it.
   */
  readonly home: string;
  /** Strips the login's secrets from any outbound error text. */
  readonly redact: (text: string) => string;
  readonly prompt: string;
  readonly system?: string;
  /** Passed verbatim to `--model`: an opaque model id, never validated here. */
  readonly model?: string;
  readonly responseFormat?: { readonly type: "json"; readonly schema?: unknown };
  /**
   * Invoked exactly once when the exchange ends, on success or failure: callers remove `home`
   * here. Errors are the callback's own to swallow.
   */
  readonly onSessionEnd?: () => Promise<void>;
}

export interface AntigravityInferenceEngineService {
  readonly start: (
    input: AntigravityInferenceStartInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
}

export class AntigravityInferenceEngine extends Context.Service<
  AntigravityInferenceEngine,
  AntigravityInferenceEngineService
>()("@sealant/api/routes/inference/antigravity-engine/AntigravityInferenceEngine") {}

/**
 * The executable and leading args an exchange spawns. Absent (production), `agy` on the PATH, which
 * the API image installs at the version workspaces get; tests run a fixture script.
 */
export const AntigravityEngineCommand = Context.Reference<readonly string[] | undefined>(
  "@sealant/api/routes/inference/antigravity-engine/AntigravityEngineCommand",
  { defaultValue: () => undefined },
);
