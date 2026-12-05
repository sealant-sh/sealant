/**
 * Server-Sent Events from the control plane's raw streaming routes (`GET /v1/events`, a session's
 * output stream), which the schema-derived `HttpApi` cannot describe. One connection is one
 * `Stream` of SSE events that ends when the body ends: reconnecting, and deciding what a reconnect
 * resumes from, belong to the caller, which knows its cursor.
 *
 * A request carries the same headers as every contract call (priority, trace, API key) and goes
 * through the same `HttpClient`, but not the retry middleware: a stream reconnects itself.
 *
 * Every route sends a `: ping` comment every 15 seconds, so a body that sends nothing for
 * {@link SSE_IDLE_TIMEOUT} is a connection that died without closing (a laptop that slept, a NAT or
 * proxy that dropped it): it fails as cut, and the caller reconnects, instead of waiting forever.
 */
import { Duration, Context, Effect, Stream } from "effect";
import { Sse } from "effect/encoding";

import { SealantStreamRefusedError, SealantTransportError } from "../errors.js";

/** What one stream connection fails with. */
export type SseConnectionError = SealantTransportError | SealantStreamRefusedError;

export interface SseConnectOptions {
  /** The route, for errors and spans: `GET /v1/events`. */
  readonly route: { readonly method: "GET"; readonly path: string };
  /** The span that opening the connection makes, e.g. `sealant.sdk.events.stream`. */
  readonly span: string;
  readonly path: string;
  readonly query: Readonly<Record<string, string | undefined>>;
  readonly headers?: Readonly<Record<string, string>>;
  /**
   * How long the body may send nothing, not even a keep-alive comment, before the connection is
   * taken for dead and fails with `SealantTransportError`. Default {@link SSE_IDLE_TIMEOUT}.
   */
  readonly idleTimeout?: Duration.Input;
  /** Runs once the server has answered with an event stream, before its first event. */
  readonly onOpen?: Effect.Effect<void>;
}

/**
 * The default {@link SseConnectOptions.idleTimeout}: three of the control plane's 15-second
 * keep-alive comments missed in a row.
 */
export const SSE_IDLE_TIMEOUT = Duration.seconds(45);

export interface SseClientShape {
  /**
   * One connection's events, ending when the body ends. A refusal a retry cannot change (4xx other
   * than 408 and 429) fails with `SealantStreamRefusedError`; anything else with
   * `SealantTransportError`, which a caller may reconnect after.
   */
  readonly connect: (options: SseConnectOptions) => Stream.Stream<Sse.Event, SseConnectionError>;
}

/** The SSE client the streaming services share, over the root's `HttpClient`. */
export class SseClient extends Context.Service<SseClient, SseClientShape>()(
  "@sealant/sdk/effect/http/SseClient",
) {}
