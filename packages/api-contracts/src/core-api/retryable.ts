/**
 * Retryability markers and guards for `@sealant/api-contracts` `Schema.TaggedError` classes.
 *
 * Follows Effect v4's own `AiError` / `GraphQLClientError` convention: transient contract errors
 * declare a prototype `get isRetryable(): boolean` getter (and rate-limit refusals also expose
 * `get retryAfter(): Duration.Duration`). Prototype getters keep wire JSON schemas and serialized
 * payloads untouched while giving both TypeScript and runtime retry combinators one source of truth.
 */
import { Duration, Predicate } from "effect";

export interface RetryableContractError {
  readonly _tag: string;
  readonly isRetryable: true;
  readonly retryAfter?: Duration.Duration;
}

export interface RateLimitedContractError extends RetryableContractError {
  readonly retryAfter: Duration.Duration;
  readonly retryAfterSeconds: number;
}

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  Predicate.isObject(value);

/**
 * True when `error` is a tagged contract rate-limit refusal (`isRetryable === true` carrying a
 * `retryAfter` `Duration` and `retryAfterSeconds`).
 */
export const isRateLimitedContractError = (error: unknown): error is RateLimitedContractError =>
  isRecord(error) &&
  typeof error["_tag"] === "string" &&
  error["isRetryable"] === true &&
  typeof error["retryAfterSeconds"] === "number" &&
  Duration.isDuration(error["retryAfter"]);

/**
 * True when `error` is a tagged contract error marked retryable (`isRetryable === true`),
 * excluding 429 rate-limit refusals. Permanent refusals (4xx, or coded 503 capability refusals
 * such as `WorkspaceServiceUnavailableError` with a `code`) return `false`.
 */
export const isTransientContractError = (error: unknown): error is RetryableContractError =>
  isRecord(error) &&
  typeof error["_tag"] === "string" &&
  error["isRetryable"] === true &&
  !isRateLimitedContractError(error);

/** True when `error` is retryable according to the API contract (transient 5xx or 429 rate limit). */
export const isRetryableContractError = (error: unknown): error is RetryableContractError =>
  isRecord(error) && typeof error["_tag"] === "string" && error["isRetryable"] === true;
