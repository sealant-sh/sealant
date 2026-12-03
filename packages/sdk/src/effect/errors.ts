import {
  sessionEndedSchema,
  workspaceErrorSchema,
  workspaceStatusSchema,
} from "@sealant/api-contracts";
/**
 * The errors the Effect SDK's own services fail with, beside the contract's (`WorkspaceNotFoundError`,
 * `SessionConflictError`, …), which reach callers unchanged. Every one is a `Schema.TaggedError`, so
 * `Effect.catchTag` reaches it and nothing needs a status code or a message to tell them apart.
 *
 *  - `SealantTransportError`: a request that never got an answer the contract describes: the
 *    connection failed, or the answer did not decode.
 *  - `SealantStreamRefusedError`: a streaming endpoint (events, session output) refused the request
 *    with a status a retry cannot change (401, 403, 404, …).
 *  - `SealantWaitTimeoutError`: a wait the caller bounded ran out.
 *  - `WorkspaceSettledError`: a workspace being waited on settled where the wait cannot end.
 *  - `SessionAttachError`: the attach socket could not be opened, or kept being cut.
 *  - `SessionEndedError`: input for a session that has ended.
 */
import { Effect, Schema } from "effect";
import { HttpClientError } from "effect/http";

/** A request that got no answer the contract describes: the transport failed or the body did not decode. */
export class SealantTransportError extends Schema.TaggedError<SealantTransportError>()(
  "SealantTransportError",
  {
    /** The SDK operation, e.g. `Workspaces.get`. */
    operation: Schema.String,
    message: Schema.String,
    /** The response's status, when there was a response. */
    status: Schema.optional(Schema.Number),
    cause: Schema.Defect(),
  },
) {
  /** A transport failure or a 5xx may succeed when asked again; a body that did not decode will not. */
  get isRetryable(): boolean {
    return this.status === undefined || this.status >= 500;
  }
}

/** A streaming endpoint refused the request with a status asking again would not change. */
export class SealantStreamRefusedError extends Schema.TaggedError<SealantStreamRefusedError>()(
  "SealantStreamRefusedError",
  {
    /** The stream, e.g. `GET /v1/events`. */
    stream: Schema.String,
    status: Schema.Number,
    message: Schema.String,
  },
) {}

/** A wait the caller bounded ran out before what it waited for happened. */
export class SealantWaitTimeoutError extends Schema.TaggedError<SealantWaitTimeoutError>()(
  "SealantWaitTimeoutError",
  {
    /** The wait, e.g. `Runs.wait`. */
    operation: Schema.String,
    /** Stable: `workspace_ready_timeout`, `workspace_image_build_stalled`, `run_wait_timeout`, … */
    code: Schema.String,
    message: Schema.String,
    /** The bound the caller set, when the wait ran out of one the caller set. */
    timeoutMs: Schema.optional(Schema.Number),
  },
) {}

/**
 * A workspace being waited on settled where the wait cannot end: `waitReady` saw it fail, stop or
 * be cancelled before it was ready. `error` is the control plane's own account, when it gave one.
 */
export class WorkspaceSettledError extends Schema.TaggedError<WorkspaceSettledError>()(
  "WorkspaceSettledError",
  {
    workspaceId: Schema.String,
    status: workspaceStatusSchema,
    message: Schema.String,
    /** The control plane's account of the failure (its `code`, and Boat's own, when Boat refused). */
    error: Schema.optional(workspaceErrorSchema),
  },
) {}

/**
 * Why an attachment failed:
 *
 *  - `initial-connect`: the first socket never opened (the upgrade was refused, or timed out).
 *  - `disconnected`: the socket was cut more times in a row than `maxReconnects` allows.
 *  - `revoked`: the control plane closed it because its credential was revoked or expired (1008);
 *    attaching again with the same credential is refused.
 *  - `overflow`: `output`'s reader fell too far behind; the attachment itself goes on.
 *  - `write-failed`: input, a resize or a signal could not be written to the socket.
 *  - `defect`: the attachment broke unexpectedly.
 *
 * Every reason but `revoked` may succeed when attached again from the last sequence received.
 */
const sessionAttachFailureSchema = Schema.Literals([
  "initial-connect",
  "disconnected",
  "revoked",
  "overflow",
  "write-failed",
  "defect",
]);
export type SessionAttachFailure = typeof sessionAttachFailureSchema.Type;

/** The attach socket could not be opened, or was cut more times in a row than the backoff allows. */
export class SessionAttachError extends Schema.TaggedError<SessionAttachError>()(
  "SessionAttachError",
  {
    sessionId: Schema.String,
    message: Schema.String,
    /** Why it failed. Every error the SDK raises sets it. */
    reason: Schema.optional(sessionAttachFailureSchema),
    /** The last close code, when the socket closed rather than failed to open. */
    closeCode: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {}

/** Input, a resize or a signal for a session that has already ended. */
export class SessionEndedError extends Schema.TaggedError<SessionEndedError>()(
  "SessionEndedError",
  {
    sessionId: Schema.String,
    ended: sessionEndedSchema,
  },
) {
  override get message(): string {
    return `Session ${this.sessionId} has ${this.ended.status}.`;
  }
}

/** Every error the SDK's own services add to the contract's. */
export type SealantSdkError =
  | SealantTransportError
  | SealantStreamRefusedError
  | SealantWaitTimeoutError
  | WorkspaceSettledError
  | SessionAttachError
  | SessionEndedError;

/** The two failures the contract does not describe: a failed transport, an answer that did not decode. */
type TransportFailure = HttpClientError.HttpClientError | Schema.SchemaError;

/** `E` with its transport failures as {@link SealantTransportError}. */
export type Transported<E> = Exclude<E, TransportFailure> | SealantTransportError;

const isTransportFailure = (error: unknown): error is TransportFailure =>
  HttpClientError.isHttpClientError(error) || Schema.isSchemaError(error);

const isContractFailure = <E>(error: E): error is Exclude<E, TransportFailure> =>
  !isTransportFailure(error);

/** `error`, a transport or decode failure, as the `SealantTransportError` of `operation`. */
const toTransportError = (operation: string, error: unknown): SealantTransportError => {
  if (HttpClientError.isHttpClientError(error)) {
    const status = "response" in error.reason ? error.reason.response.status : undefined;
    return new SealantTransportError({
      operation,
      message: `${operation} failed: ${error.message}`,
      ...(status === undefined ? {} : { status }),
      cause: error,
    });
  }
  return new SealantTransportError({
    operation,
    message: `${operation} got an answer that did not decode: ${
      error instanceof Error ? error.message : String(error)
    }`,
    cause: error,
  });
};

/**
 * Names `effect`'s transport and decode failures as `operation`'s `SealantTransportError`, leaving
 * every contract error as it is, so a caller matches either with `Effect.catchTag`.
 */
export const transported =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, Transported<E>, R> =>
    Effect.mapError(effect, (error) =>
      isContractFailure(error) ? error : toTransportError(operation, error),
    );
