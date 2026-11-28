/**
 * Retryability markers and guards for `@sealant/api-contracts` `Schema.TaggedError` classes.
 *
 * Transient server failures (`*InternalServerError`, `*BadGatewayError`, transient
 * `*ServiceUnavailableError`) declare `get retryable(): true`; rate-limit refusals
 * (`BudgetExceededError`, `InferenceBudgetExceededError`) declare `get retryable(): "rate-limited"`.
 * Prototype getters keep wire JSON schemas and serialized payloads untouched while giving both
 * TypeScript and runtime retry combinators a single contract-level source of truth.
 */
import { Predicate } from "effect";

export type ContractErrorRetryability = true | "rate-limited";

export interface TransientContractError {
  readonly _tag: string;
  readonly retryable: true;
}

export interface RateLimitedContractError {
  readonly _tag: string;
  readonly retryable: "rate-limited";
  readonly retryAfterSeconds: number;
}

export type RetryableContractError = TransientContractError | RateLimitedContractError;

const isRecord = (value: unknown): value is Record<PropertyKey, unknown> =>
  Predicate.isObject(value);

/**
 * True when `error` is a tagged contract error marked transient (`retryable === true`), such as a
 * 500/502/503 server or upstream failure. Permanent refusals (4xx, or 503 capability refusals like
 * `WorkspaceServiceUnavailableError` with a `code`) return `false`.
 */
export const isTransientContractError = (error: unknown): error is TransientContractError =>
  isRecord(error) && typeof error["_tag"] === "string" && error["retryable"] === true;

/**
 * True when `error` is a tagged contract rate-limit refusal (`retryable === "rate-limited"`),
 * carrying `retryAfterSeconds`.
 */
export const isRateLimitedContractError = (error: unknown): error is RateLimitedContractError =>
  isRecord(error) &&
  typeof error["_tag"] === "string" &&
  error["retryable"] === "rate-limited" &&
  typeof error["retryAfterSeconds"] === "number";

/** True when `error` is either transient or rate-limited according to the API contract. */
export const isRetryableContractError = (error: unknown): error is RetryableContractError =>
  isTransientContractError(error) || isRateLimitedContractError(error);
