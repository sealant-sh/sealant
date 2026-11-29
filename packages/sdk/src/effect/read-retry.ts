/**
 * Retrying a read of a run while it is being waited on. Every read is an idempotent GET, so a read
 * the control plane refused for now (a 429 from a budget), failed on its side (5xx), or that never
 * arrived (a transport error) is read again, after the `Retry-After` the answer named or a short
 * backoff, within a bounded total wait. Anything else (a 404, a 400, a body that does not decode)
 * fails at once. Either way the failure names the run, so a caller can still read its result.
 */
import { isRateLimitedContractError, isTransientContractError } from "@sealant/api-contracts";
import { Duration, Effect, Result } from "effect";
import { HttpClientError } from "effect/http";

import { SealantApiError } from "../errors.js";
import { elapsed } from "../internal/clock.js";
import { toSealantError } from "../internal/map-error.js";
import { SealantTransportError } from "./errors.js";
import { CurrentRetryPolicy, NO_HTTP_RETRY_POLICY, parseRetryAfterMs } from "./retry-middleware.js";

/** The first backoff when the answer names no `Retry-After`; it doubles up to the cap. */
const READ_RETRY_FIRST_MS = 100;
const READ_RETRY_MAX_BACKOFF_MS = 2_000;
/** The most one read waits across all its retries: a whole budget window, and no more. */
export const READ_RETRY_BUDGET_MS = 60_000;

const statusOf = (error: unknown): number | undefined => {
  if (isRateLimitedContractError(error)) return 429;
  if (isTransientContractError(error)) {
    const tag = error["_tag"];
    if (tag.endsWith("BadGatewayError")) return 502;
    if (tag.endsWith("UnavailableError")) return 503;
    return 500;
  }
  if (HttpClientError.isHttpClientError(error) && "response" in error.reason) {
    return error.reason.response.status;
  }
  return undefined;
};

/**
 * How long to wait before reading again after `error` on retry number `attempt` (from 0), or
 * `undefined` when the failure is not one a second read can fix.
 */
export const readRetryDelayMs = (
  error: unknown,
  attempt: number,
  now: number = Date.now(),
  options?: { readonly retryBudgetExceeded?: boolean },
): number | undefined => {
  const retryBudget = options?.retryBudgetExceeded ?? true;
  const backoff = Math.min(READ_RETRY_FIRST_MS * 2 ** attempt, READ_RETRY_MAX_BACKOFF_MS);
  if (isRateLimitedContractError(error)) {
    return retryBudget ? Math.max(error.retryAfterSeconds * 1_000, backoff) : undefined;
  }
  if (isTransientContractError(error)) {
    return backoff;
  }
  if (!HttpClientError.isHttpClientError(error)) return undefined;
  const { reason } = error;
  if (reason instanceof HttpClientError.TransportError) return backoff;
  if (!("response" in reason)) return undefined;
  const status = reason.response.status;
  if (status === 429 && !retryBudget) return undefined;
  if (status !== 429 && status < 500) return undefined;
  const after = parseRetryAfterMs(reason.response.headers["retry-after"], now);
  return after === undefined ? backoff : Math.max(after, backoff);
};

/**
 * Runs `read`, reading again on a failure {@link readRetryDelayMs} admits, until the total wait
 * would pass {@link READ_RETRY_BUDGET_MS} or `deadline`. The failure it ends with names the run.
 */
export const retryRead = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  options: { readonly runId: string; readonly what: string; readonly deadline: number },
): Effect.Effect<A, SealantApiError, R> =>
  Effect.gen(function* () {
    let waited = 0;
    // Own the retry schedule here (up to 60 s / deadline) without nesting middleware retries,
    // while keeping the middleware's per-attempt HTTP read timeout active.
    const singleAttempt = Effect.provideService(read, CurrentRetryPolicy, NO_HTTP_RETRY_POLICY);
    for (let attempt = 0; ; attempt += 1) {
      const result = yield* Effect.result(singleAttempt);
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      // The Retry-After date is read on the wall clock; the deadline is on elapsed().
      const delay = readRetryDelayMs(error, attempt);
      const room = Math.min(READ_RETRY_BUDGET_MS - waited, options.deadline - elapsed());
      if (delay === undefined || delay > room) {
        const mapped = toSealantError(error);
        const status = statusOf(error);
        const tries = attempt === 0 ? "" : ` (read ${String(attempt + 1)} times)`;
        return yield* Effect.fail(
          new SealantApiError(
            `Reading ${options.what} of exec run ${options.runId} failed${tries}: ${mapped.message}`,
            { code: mapped.code, ...(status === undefined ? {} : { status }), cause: error },
          ),
        );
      }
      yield* Effect.sleep(Duration.millis(delay));
      waited += delay;
    }
  });

/**
 * Retries an idempotent workspace status read on transient transport errors and 5xx responses,
 * within {@link READ_RETRY_BUDGET_MS} and `deadline`, failing with `SealantTransportError` naming
 * the workspace once they run out. Non-retryable failures — including 429
 * budget refusals, which callers translate into `workspace_readiness_refused` /
 * `workspace_stop_observation_refused` — fail immediately unchanged.
 */
export const retryWorkspaceRead = <A, E, R>(
  read: Effect.Effect<A, E, R>,
  options: { readonly workspaceId: string; readonly deadline: number },
): Effect.Effect<A, E | SealantTransportError, R> =>
  Effect.gen(function* () {
    let waited = 0;
    const singleAttempt = Effect.provideService(read, CurrentRetryPolicy, NO_HTTP_RETRY_POLICY);
    for (let attempt = 0; ; attempt += 1) {
      const result = yield* Effect.result(singleAttempt);
      if (Result.isSuccess(result)) return result.success;
      const error = result.failure;
      const delay = readRetryDelayMs(error, attempt, Date.now(), { retryBudgetExceeded: false });
      if (delay === undefined) {
        return yield* Effect.fail(error);
      }
      const room = Math.min(READ_RETRY_BUDGET_MS - waited, options.deadline - elapsed());
      if (delay > room) {
        const mapped = toSealantError(error);
        const status = statusOf(error);
        const tries = attempt === 0 ? "" : ` (read ${String(attempt + 1)} times)`;
        return yield* new SealantTransportError({
          operation: "Workspaces.get",
          message: `Reading workspace ${options.workspaceId} failed${tries}: ${mapped.message}`,
          ...(status === undefined ? {} : { status }),
          cause: error,
        });
      }
      yield* Effect.sleep(Duration.millis(delay));
      waited += delay;
    }
  });
