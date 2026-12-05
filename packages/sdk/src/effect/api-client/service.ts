/**
 * The control-plane wire client — DERIVED, never hand-written.
 *
 * `HttpApiClient.make(ControlPlaneAPI)` generates a fully-typed client directly from the
 * `@sealant/api-contracts` Effect `HttpApi` definition (the single source of truth): requests are
 * encoded and responses decoded by the SAME `Schema`s, and the typed error channel carries the same
 * `TaggedError`s the server declares. No codegen step, no generated artifact, no drift — change the
 * contract and these call sites move with it. (OpenAPI/`buf generate` is reserved for non-TypeScript
 * clients, per SEALANT-PLAN §8.)
 *
 * The client is built over whatever `HttpClient` the composition root provides (`FetchHttpClient`,
 * a platform client, a test client), so an Effect app's own middleware, tracer and test doubles see
 * every request the SDK makes. Its layers are in `layer.ts`.
 */
import type { ControlPlaneAPI } from "@sealant/api-contracts";
import { Context } from "effect";
import type { HttpApiClient } from "effect/http-api";

import type { SealantConfig as PublicSealantConfig } from "../../types.js";
import type { RequestPriorityLevel } from "../context.js";

/**
 * An operation's own priority, used when the caller set none: session controls provide
 * `interactive`. Providing it never changes concurrent requests.
 */
export const CurrentRequestPriority = Context.Reference<RequestPriorityLevel | undefined>(
  "@sealant/sdk/effect/api-client/CurrentRequestPriority",
  { defaultValue: () => undefined },
);

/**
 * A host that is not Effect resolves its priority at each dispatch (the Promise facade's
 * `requestPriority`, read from its own request context). Read once, when the client is built.
 */
export const HostRequestPriority = Context.Reference<PublicSealantConfig["requestPriority"]>(
  "@sealant/sdk/effect/api-client/HostRequestPriority",
  { defaultValue: () => undefined },
);

/** The fully-typed control-plane client, derived from the `@sealant/api-contracts` HttpApi. */
export type ControlPlaneClient = HttpApiClient.ForApi<typeof ControlPlaneAPI>;

export class SealantApiClient extends Context.Service<SealantApiClient, ControlPlaneClient>()(
  "@sealant/sdk/effect/api-client/SealantApiClient",
) {}
