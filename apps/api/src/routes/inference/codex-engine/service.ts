import type { EndpointUrl } from "@sealant/api-contracts";
import { Context, Effect } from "effect";

import { InferenceEngineError, type InferenceEngineTurn } from "../claude-engine/service.js";

// ---------------------------------------------------------------------------------------------
// Service contract (contract first; live implementation below, composed at the boundary)
// ---------------------------------------------------------------------------------------------

export interface CodexInferenceStartInput {
  /** A provisioned private home dir holding the decrypted auth.json (see @sealant/credentials). */
  readonly codexHome: string;
  /**
   * The endpoint an API key's requests go to, instead of OpenAI's. Only beside an auth.json that
   * holds a key: the CLI sends that key to it as a bearer token.
   */
  readonly endpoint?: EndpointUrl;
  /** Strips the login's secrets and its endpoint's URL from any outbound error text. */
  readonly redact: (text: string) => string;
  readonly prompt: string;
  readonly system?: string;
  /** Passed verbatim to `-m` — an opaque model id, never validated here. */
  readonly model?: string;
  readonly responseFormat?: { readonly type: "json"; readonly schema?: unknown };
  /**
   * Invoked exactly once when the exchange ends — success OR failure. Callers hook their
   * read-back-and-persist + cleanup here (the CLI may have rotated auth.json even when the
   * exchange failed). Fire-and-forget: errors are the callback's own to swallow.
   */
  readonly onSessionEnd?: () => Promise<void>;
}

export interface CodexInferenceEngineService {
  readonly start: (
    input: CodexInferenceStartInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
}

export class CodexInferenceEngine extends Context.Service<
  CodexInferenceEngine,
  CodexInferenceEngineService
>()("@sealant/api/routes/inference/codex-engine/CodexInferenceEngine") {}

/**
 * The CLI's config for an endpoint, observed on 0.148.0 and 0.160.1. `requires_openai_auth` makes a
 * custom provider send the auth.json key as its bearer token (without it, no Authorization header);
 * the provider must not be named "OpenAI", and `OPENAI_BASE_URL` is not read. A dead endpoint
 * otherwise retries forever.
 */
export const codexEndpointConfig = (endpoint: EndpointUrl): string =>
  [
    `model_provider = "custom-endpoint"`,
    `[model_providers.custom-endpoint]`,
    `name = "Custom endpoint"`,
    `base_url = ${JSON.stringify(endpoint)}`,
    `wire_api = "responses"`,
    `requires_openai_auth = true`,
    `[features]`,
    `unbounded_connection_retries = false`,
    `[analytics]`,
    `enabled = false`,
    ``,
  ].join("\n");

/**
 * The executable and leading args an exchange spawns. Absent (production), the pinned
 * `@openai/codex` launcher, resolved per exchange; tests run a fixture script.
 */
export const CodexEngineCommand = Context.Reference<readonly string[] | undefined>(
  "@sealant/api/routes/inference/codex-engine/CodexEngineCommand",
  { defaultValue: () => undefined },
);
