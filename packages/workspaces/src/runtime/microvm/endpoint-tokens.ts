/**
 * Endpoint tokens for MicroVM control connections.
 *
 * Every request to a MicroVM's inbound endpoint — the launch-material push, health, and each
 * WebSocket upgrade for the control channel — must carry a token minted with
 * `CreateMicrovmAuthToken`, valid for at most 60 minutes and scoped to the VM and port
 * (https://docs.aws.amazon.com/lambda/latest/microvm-api/API_CreateMicrovmAuthToken.html). The
 * response carries no expiry, so it is computed here from the mint time, read from `Clock`.
 *
 * Policy:
 *   - one cached token per VM (a bounded `Cache`), minted again once it is within the refresh
 *     margin of expiry, so a burst of connections shares one mint and no connection starts with a
 *     token about to lapse. A failed mint is not cached: the next caller mints again;
 *   - `hold` keeps a VM's token fresh for as long as its scope is open (a launch, a recovery): a
 *     fiber mints again at the margin before every expiry, so a reconnect after the proxy drops the
 *     connection needs no round trip. Holds on one VM share each mint. Whether the proxy cuts an
 *     ESTABLISHED WebSocket when its upgrade token expires is undocumented (POC note, risk #2); the
 *     consumer's reconnect path is what survives either answer, and this store only guarantees it
 *     a fresh token.
 *
 * Build one store per process and share it: a store per request would mint per request.
 */
import {
  Cache,
  Cause,
  Clock,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Result,
  Schema,
  Scope,
} from "effect";

import {
  ConnectMaterialError,
  type WebSocketConnectMaterial,
} from "../../sealantd/runtime/service.js";
import {
  PROXY_AUTH_HEADER,
  PROXY_PORT_HEADER,
  PROXY_SUBPROTOCOL,
  proxyAuthSubprotocol,
  proxyPortSubprotocol,
} from "./agent-contract.js";
import { createLiveMicrovmApi, type MicrovmApi } from "./api.js";
import {
  AGENT_DEFAULT_PORT,
  MICROVM_ENDPOINT_TOKEN_MAX_MINUTES,
  type MicrovmRuntimeConfig,
  type MicrovmRuntimeEnvLike,
} from "./config.js";

export interface MicrovmEndpointTokensOptions {
  readonly api: Pick<MicrovmApi, "createAuthToken">;
  /** The agent port every token is scoped to. */
  readonly port: number;
  readonly ttlMinutes: number;
  /** How long before expiry a token is minted again. Shorter than the TTL. */
  readonly refreshMarginMs: number;
  readonly webSocketAuth: "header" | "subprotocol";
}

/** `CreateMicrovmAuthToken` failed for this VM. */
export class MicrovmTokenMintError extends Schema.TaggedError<MicrovmTokenMintError>()(
  "MicrovmTokenMintError",
  { microvmId: Schema.String, message: Schema.String, cause: Schema.Defect() },
) {}

/** A process's MicroVM endpoint tokens. */
export interface MicrovmEndpointTokens {
  /** A token with at least the refresh margin of validity left; mints when needed. */
  readonly token: (microvmId: string) => Effect.Effect<string, MicrovmTokenMintError>;
  /** Headers for a plain HTTPS request to the VM's endpoint. */
  readonly headers: (
    microvmId: string,
  ) => Effect.Effect<Record<string, string>, MicrovmTokenMintError>;
  /** The `prepare` material for a websocket control target bound to this VM, minted per open. */
  readonly connectMaterial: (
    microvmId: string,
  ) => Effect.Effect<WebSocketConnectMaterial, ConnectMaterialError>;
  /** Keep this VM's token fresh until the scope closes. */
  readonly hold: (microvmId: string) => Effect.Effect<void, never, Scope.Scope>;
  /** Drop what is cached for a VM that is gone (stop, fence), and end its holds' refreshes. */
  readonly forget: (microvmId: string) => Effect.Effect<void>;
  /** When the cached token for a VM expires, in `Clock` milliseconds. */
  readonly expiresAt: (microvmId: string) => Effect.Effect<number | undefined>;
}

interface MintedToken {
  readonly token: string;
  /** When the token stops being valid: its mint time plus the TTL. */
  readonly expiresAt: number;
  /** When the cache stops serving it: the margin before expiry, from when the mint answered. */
  readonly refreshAt: number;
}

/**
 * How many VMs' tokens one process keeps. A process talks to the VMs of the runs it serves; past
 * this, the least recently used VM's token is minted again on its next use.
 */
const TOKEN_CAPACITY = 4096;

/** The store over `options`. Holds fork into their own scopes; the store itself needs none. */
export const makeMicrovmEndpointTokens = (
  options: MicrovmEndpointTokensOptions,
): Effect.Effect<MicrovmEndpointTokens> =>
  Effect.gen(function* () {
    const ttlMs = options.ttlMinutes * 60_000;
    // The runtime config refuses a margin that is not shorter than the TTL; a margin past it here
    // would serve no token at all, so it is held to half the TTL.
    const marginMs = Math.min(options.refreshMarginMs, Math.floor(ttlMs / 2));
    const servedMs = ttlMs - marginMs;

    const mint = (microvmId: string): Effect.Effect<MintedToken, MicrovmTokenMintError> =>
      Effect.gen(function* () {
        const mintedAt = yield* Clock.currentTimeMillis;
        const token = yield* Effect.tryPromise({
          try: () =>
            options.api.createAuthToken({
              microvmId,
              expirationInMinutes: options.ttlMinutes,
              port: options.port,
            }),
          catch: (cause) =>
            new MicrovmTokenMintError({
              microvmId,
              message: `minting the MicroVM's endpoint token failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              cause,
            }),
        });
        const answeredAt = yield* Clock.currentTimeMillis;
        return { token, expiresAt: mintedAt + ttlMs, refreshAt: answeredAt + servedMs };
      });

    const cache = yield* Cache.makeWith(mint, {
      capacity: TOKEN_CAPACITY,
      // Served until the margin before expiry; a failed mint is never served again.
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.millis(servedMs) : Duration.zero),
    });
    // The refresh fiber of every open hold, by VM. A VM leaves the map with its last hold, or
    // when `forget` ends them, so a process keeps nothing for the VMs it no longer holds.
    const holds = new Map<string, Set<Fiber.Fiber<void>>>();
    const release = (microvmId: string, fiber: Fiber.Fiber<void>) =>
      Effect.sync(() => {
        const held = holds.get(microvmId);
        if (held === undefined) return;
        held.delete(fiber);
        if (held.size === 0) holds.delete(microvmId);
      });

    const token = (microvmId: string) =>
      Effect.map(Cache.get(cache, microvmId), (minted) => minted.token);

    const headers = (microvmId: string) =>
      Effect.map(
        token(microvmId),
        (value): Record<string, string> => ({
          [PROXY_AUTH_HEADER]: value,
          [PROXY_PORT_HEADER]: String(options.port),
        }),
      );

    const connectMaterial = (microvmId: string) =>
      token(microvmId).pipe(
        Effect.map(
          (value): WebSocketConnectMaterial =>
            options.webSocketAuth === "header"
              ? {
                  headers: {
                    [PROXY_AUTH_HEADER]: value,
                    [PROXY_PORT_HEADER]: String(options.port),
                  },
                }
              : {
                  protocols: [
                    PROXY_SUBPROTOCOL,
                    proxyAuthSubprotocol(value),
                    proxyPortSubprotocol(options.port),
                  ],
                },
        ),
        Effect.mapError(
          (error) => new ConnectMaterialError({ message: error.message, cause: error }),
        ),
      );

    /**
     * Mint when the cached token is due, then sleep until the next one is: concurrent holds' gets
     * share each mint. A failed mint is tried again after the margin.
     */
    const refresh = (microvmId: string): Effect.Effect<void> =>
      Effect.gen(function* () {
        for (;;) {
          const minted = yield* Effect.result(Cache.get(cache, microvmId));
          if (Result.isFailure(minted)) {
            yield* Effect.sleep(Duration.millis(marginMs));
            continue;
          }
          const now = yield* Clock.currentTimeMillis;
          yield* Effect.sleep(Duration.millis(Math.max(1, minted.success.refreshAt - now)));
        }
      });

    const hold = (microvmId: string) =>
      Effect.uninterruptible(
        Effect.gen(function* () {
          const fiber = yield* refresh(microvmId).pipe(
            Effect.tapCause((cause) =>
              Cause.hasInterruptsOnly(cause)
                ? Effect.void
                : Effect.logError("MicroVM endpoint token refresh stopped", cause),
            ),
            Effect.forkScoped,
          );
          const held = holds.get(microvmId) ?? new Set<Fiber.Fiber<void>>();
          held.add(fiber);
          holds.set(microvmId, held);
          yield* Effect.addFinalizer(() => release(microvmId, fiber));
        }),
      );

    const forget = (microvmId: string) =>
      Effect.gen(function* () {
        const held = holds.get(microvmId);
        holds.delete(microvmId);
        yield* Cache.invalidate(cache, microvmId);
        if (held !== undefined) yield* Fiber.interruptAll(held);
      });

    const expiresAt = (microvmId: string) =>
      Effect.map(Cache.getOption(cache, microvmId), (minted) =>
        Option.isSome(minted) ? minted.value.expiresAt : undefined,
      ).pipe(Effect.catch(() => Effect.succeed(undefined)));

    return { token, headers, connectMaterial, hold, forget, expiresAt };
  });

/**
 * A token store for any process that opens control connections to MicroVM workspaces (API, SSH
 * gateway, worker telemetry): needs only the region and the token knobs, never the launch
 * contract. Undefined when `SEALANT_MICROVM_REGION` is unset. Credentials come from the AWS
 * default provider chain.
 */
export const microvmEndpointTokensFromEnv = (
  env: Pick<
    MicrovmRuntimeEnvLike,
    | "SEALANT_MICROVM_REGION"
    | "SEALANT_MICROVM_AGENT_PORT"
    | "SEALANT_MICROVM_TOKEN_TTL_MINUTES"
    | "SEALANT_MICROVM_TOKEN_REFRESH_MARGIN_MS"
    | "SEALANT_MICROVM_WS_AUTH"
  >,
  api?: Pick<MicrovmApi, "createAuthToken">,
): Effect.Effect<MicrovmEndpointTokens | undefined> => {
  const region = env.SEALANT_MICROVM_REGION;
  if (region === undefined) {
    return Effect.succeed(undefined);
  }
  return makeMicrovmEndpointTokens({
    api: api ?? createLiveMicrovmApi({ region }),
    port: env.SEALANT_MICROVM_AGENT_PORT ?? AGENT_DEFAULT_PORT,
    ttlMinutes: env.SEALANT_MICROVM_TOKEN_TTL_MINUTES ?? MICROVM_ENDPOINT_TOKEN_MAX_MINUTES,
    refreshMarginMs: env.SEALANT_MICROVM_TOKEN_REFRESH_MARGIN_MS ?? 300_000,
    webSocketAuth: env.SEALANT_MICROVM_WS_AUTH ?? "header",
  });
};

/** The token store a MicroVM runtime's config describes: the worker's, shared with its adapter. */
export const microvmEndpointTokensForConfig = (
  config: Pick<
    MicrovmRuntimeConfig,
    | "agentPort"
    | "endpointTokenTtlMinutes"
    | "endpointTokenRefreshMarginMs"
    | "endpointWebSocketAuth"
  >,
  api: Pick<MicrovmApi, "createAuthToken">,
): Effect.Effect<MicrovmEndpointTokens> =>
  makeMicrovmEndpointTokens({
    api,
    port: config.agentPort,
    ttlMinutes: config.endpointTokenTtlMinutes,
    refreshMarginMs: config.endpointTokenRefreshMarginMs,
    webSocketAuth: config.endpointWebSocketAuth,
  });
