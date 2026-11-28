/**
 * Shared Effect HTTP retry/timeout middleware and Effect-level transient retry combinator.
 *
 * Every control-plane request goes through `withHttpRetryMiddleware` in `api-client.ts`:
 *   - Safe reads (`GET`, `HEAD`) get a bounded per-attempt timeout (default 15 s, preventing a dead
 *     socket from sitting for undici's 300 s default) and automatic exponential-backoff retries on
 *     transport errors, timeouts, and transient 5xx/408 responses (honoring `Retry-After`).
 *   - Writes carrying an `idempotency-key` (`POST`, `PUT`) retry `TransportError` only — never HTTP
 *     status responses (e.g. a 503 capability refusal like `unsupported-runtime` is never retried).
 *   - HTTP 429 (`BudgetExceededError`) is NOT retried by default so admission refusals surface
 *     immediately unless a caller opts in via `CurrentRetryPolicy`.
 *   - Unkeyed writes (`POST`, `PATCH`, `DELETE`) are never retried.
 *
 * For Effect-native callers above the HTTP layer, `retryTransientEffect` composes `Effect.retry`
 * with the contract's `retryable` markers (`isTransientContractError` / `isRateLimitedContractError`)
 * and `HttpClientError` transport failures.
 */
import { isRateLimitedContractError, isTransientContractError } from "@sealant/api-contracts";
import { Context, Data, Duration, Effect, Option, Schedule } from "effect";
import { HttpClient, HttpClientError, type HttpClientResponse } from "effect/http";

export interface HttpRetryPolicy {
  /** Max retry attempts after the initial attempt (`0` disables retries). */
  readonly maxRetries: number;
  /** Initial backoff delay in milliseconds before doubling. */
  readonly initialBackoffMs: number;
  /** Cap on exponential backoff delay in milliseconds. */
  readonly maxBackoffMs: number;
  /** Per-attempt timeout in milliseconds for safe reads (`GET`/`HEAD`); `undefined` disables it. */
  readonly requestTimeoutMs: number | undefined;
  /** Also retry HTTP 429 responses (default `false` so callers observe `BudgetExceededError`). */
  readonly retryBudgetExceeded: boolean;
  /** Also retry `TransportError` on `POST`/`PUT` carrying `idempotency-key` (default `true`). */
  readonly retryIdempotentWrites: boolean;
}

export const DEFAULT_HTTP_RETRY_POLICY: HttpRetryPolicy = {
  maxRetries: 3,
  initialBackoffMs: 100,
  maxBackoffMs: 2_000,
  requestTimeoutMs: 15_000,
  retryBudgetExceeded: false,
  retryIdempotentWrites: true,
};

/** Disables middleware retries while keeping the per-attempt read timeout active. */
export const NO_HTTP_RETRY_POLICY: HttpRetryPolicy = {
  ...DEFAULT_HTTP_RETRY_POLICY,
  maxRetries: 0,
};

/** Per-fiber HTTP retry policy; providing it never mutates concurrent requests. */
export const CurrentRetryPolicy = Context.Reference<HttpRetryPolicy>(
  "@sealant/sdk/CurrentRetryPolicy",
  { defaultValue: () => DEFAULT_HTTP_RETRY_POLICY },
);

/** Parses an HTTP `Retry-After` header (delay-seconds or HTTP-date) into milliseconds. */
export const parseRetryAfterMs = (
  value: string | undefined,
  now: number = Date.now(),
): number | undefined => {
  if (value === undefined || value.trim().length === 0) return undefined;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1_000);
  const at = Date.parse(value);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
};

const isRetryableHttpStatus = (status: number, retryBudgetExceeded: boolean): boolean =>
  status === 408 ||
  status === 500 ||
  status === 502 ||
  status === 503 ||
  status === 504 ||
  (retryBudgetExceeded && status === 429);

const isTransportError = (error: unknown): boolean =>
  HttpClientError.isHttpClientError(error) &&
  error.reason instanceof HttpClientError.TransportError;

class RetryableResponseError extends Data.TaggedError("RetryableResponseError")<{
  readonly response: HttpClientResponse.HttpClientResponse;
}> {}

const retryAfterFromAttemptError = (error: unknown): number | undefined => {
  if (error instanceof RetryableResponseError) {
    return parseRetryAfterMs(error.response.headers["retry-after"]);
  }
  if (HttpClientError.isHttpClientError(error) && "response" in error.reason) {
    return parseRetryAfterMs(error.reason.response.headers["retry-after"]);
  }
  if (isRateLimitedContractError(error)) {
    return Math.max(0, error.retryAfterSeconds * 1_000);
  }
  return undefined;
};

const makeBackoffSchedule = (policy: Pick<HttpRetryPolicy, "initialBackoffMs" | "maxBackoffMs">) =>
  Schedule.exponential(Duration.millis(policy.initialBackoffMs)).pipe(
    Schedule.modifyDelay(({ duration, input }) => {
      const capped = Duration.min(duration, Duration.millis(policy.maxBackoffMs));
      const retryAfterMs = retryAfterFromAttemptError(input);
      return Effect.succeed(
        retryAfterMs === undefined ? capped : Duration.max(capped, Duration.millis(retryAfterMs)),
      );
    }),
  );

/**
 * Wraps an Effect `HttpClient` with default per-attempt timeouts for safe reads (`GET`/`HEAD`)
 * and bounded transient retries governed by {@link CurrentRetryPolicy}.
 */
export const withHttpRetryMiddleware = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  HttpClient.transform(client, (responseEffect, request) =>
    Effect.gen(function* () {
      const policy = yield* CurrentRetryPolicy;
      const isSafeRead = request.method === "GET" || request.method === "HEAD";
      const isIdempotentWrite =
        (request.method === "POST" || request.method === "PUT") &&
        request.headers["idempotency-key"] !== undefined;

      if (!isSafeRead && !(isIdempotentWrite && policy.retryIdempotentWrites)) {
        return yield* responseEffect;
      }

      if (isSafeRead) {
        const timeoutMs = policy.requestTimeoutMs;
        const timedAttempt: Effect.Effect<
          HttpClientResponse.HttpClientResponse,
          HttpClientError.HttpClientError
        > =
          timeoutMs === undefined
            ? responseEffect
            : Effect.flatMap(
                Effect.timeoutOption(responseEffect, Duration.millis(timeoutMs)),
                Option.match({
                  onSome: Effect.succeed,
                  onNone: () =>
                    Effect.fail(
                      new HttpClientError.HttpClientError({
                        reason: new HttpClientError.TransportError({
                          request,
                          description: `Request timed out after ${String(timeoutMs)}ms`,
                        }),
                      }),
                    ),
                }),
              );

        if (policy.maxRetries <= 0) {
          return yield* timedAttempt;
        }

        const attempt = Effect.flatMap(timedAttempt, (response) =>
          isRetryableHttpStatus(response.status, policy.retryBudgetExceeded)
            ? Effect.fail(new RetryableResponseError({ response }))
            : Effect.succeed(response),
        );

        return yield* attempt.pipe(
          Effect.retry({
            schedule: makeBackoffSchedule(policy),
            times: policy.maxRetries,
            while: (error) =>
              error instanceof RetryableResponseError ||
              isTransportError(error) ||
              (HttpClientError.isHttpClientError(error) &&
                "response" in error.reason &&
                isRetryableHttpStatus(error.reason.response.status, policy.retryBudgetExceeded)),
          }),
          Effect.catchTag("RetryableResponseError", ({ response }) => Effect.succeed(response)),
        );
      }

      if (policy.maxRetries <= 0) {
        return yield* responseEffect;
      }

      return yield* responseEffect.pipe(
        Effect.retry({
          schedule: makeBackoffSchedule(policy),
          times: policy.maxRetries,
          while: isTransportError,
        }),
      );
    }),
  );

/**
 * True when `error` is a transient failure according to either the API contract's `retryable`
 * tags (`isTransientContractError` / optional `isRateLimitedContractError`) or Effect's
 * `HttpClientError` (`TransportError` or transient HTTP status).
 */
export const isTransientSdkError = (
  error: unknown,
  options?: { readonly retryBudgetExceeded?: boolean },
): boolean => {
  const retryBudget = options?.retryBudgetExceeded ?? false;
  if (isTransientContractError(error)) return true;
  if (retryBudget && isRateLimitedContractError(error)) return true;
  if (!HttpClientError.isHttpClientError(error)) return false;
  if (error.reason instanceof HttpClientError.TransportError) return true;
  if ("response" in error.reason) {
    return isRetryableHttpStatus(error.reason.response.status, retryBudget);
  }
  return false;
};

export interface RetryTransientEffectOptions {
  readonly maxRetries?: number;
  readonly initialBackoffMs?: number;
  readonly maxBackoffMs?: number;
  readonly retryBudgetExceeded?: boolean;
}

/**
 * Retries an Effect on contract-tagged transient errors (`retryable === true`), `TransportError`s,
 * and transient HTTP responses using Effect's `Schedule.exponential` (honoring `Retry-After` and
 * `retryAfterSeconds`).
 */
export const retryTransientEffect =
  (options: RetryTransientEffectOptions = {}) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> => {
    const maxRetries = options.maxRetries ?? DEFAULT_HTTP_RETRY_POLICY.maxRetries;
    if (maxRetries <= 0) return effect;
    const retryBudgetExceeded = options.retryBudgetExceeded ?? false;
    return effect.pipe(
      Effect.retry({
        schedule: makeBackoffSchedule({
          initialBackoffMs: options.initialBackoffMs ?? DEFAULT_HTTP_RETRY_POLICY.initialBackoffMs,
          maxBackoffMs: options.maxBackoffMs ?? DEFAULT_HTTP_RETRY_POLICY.maxBackoffMs,
        }),
        times: maxRetries,
        while: (error) => isTransientSdkError(error, { retryBudgetExceeded }),
      }),
    );
  };
