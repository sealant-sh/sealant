/**
 * Inference on connected accounts — run short, tool-calling inference loops on the caller's OWN
 * subscription (their connected Claude, Codex or Antigravity account), server-side, WITHOUT the
 * caller ever seeing secret material.
 *
 * COMPLIANCE (docs/connected-accounts-design.md, load-bearing): stored subscription credentials are
 * NEVER used for raw model-API calls. The server resolves the account reference, decrypts, and
 * invokes the OFFICIAL runtime for the account's provider — the Claude Agent SDK for claude
 * accounts, the Codex CLI (against a private per-invocation CODEX_HOME) for codex accounts, the
 * Antigravity CLI (`agy`, against a private per-invocation HOME) for antigravity accounts — the
 * exact consumption paths the vendors document for third-party apps. Requests carry account
 * REFERENCES only; responses carry assistant turns only; token material never crosses this surface
 * in either direction.
 *
 * The tool loop is CALLER-EXECUTED: the request may define JSON-schema tools; when the model calls
 * one, the server parks the run and responds with the pending `toolCalls` turn + a `sessionId`; the
 * caller executes the tools on ITS side and posts the results back with that `sessionId`, repeating
 * until a `text` turn arrives. Sessions are held in memory by the serving process and expire after
 * a few idle minutes — callers must handle `InferenceNotFoundError` on a continuation by starting
 * the exchange over. Caller-defined tools are claude-only today: a codex or antigravity exchange
 * settles in one turn, and sending `tools` with either account is a 400.
 */
import { Duration, Schema } from "effect";
import { HttpApiEndpoint, HttpApiGroup, HttpApiSchema, OpenApi } from "effect/http-api";

import { budgetExceededFields } from "./budgets.js";
import { connectedAccountLoginClassSchema } from "./connected-accounts.js";
import { PersonId } from "./person-id.js";

const NonEmptyString = Schema.String.check(Schema.isNonEmpty(), Schema.isTrimmed());

/**
 * Connected-account selection — the same reference shape as workspace creation: values are account
 * ids (`cacc_…`) or per-provider account names; explicit entries win over the profile's bindings.
 * Selecting more than one of `claude`, `codex` and `antigravity` in one exchange is ambiguous (400).
 * A profileId-only selection takes the profile's claude binding, else its codex binding, else its
 * antigravity binding.
 */
export const inferenceCredentialsSchema = Schema.Struct({
  profileId: Schema.optional(NonEmptyString),
  claude: Schema.optional(NonEmptyString),
  codex: Schema.optional(NonEmptyString),
  /** Read only by a control plane that reports `features.inferenceAntigravity`. */
  antigravity: Schema.optional(NonEmptyString),
});
export type InferenceCredentials = typeof inferenceCredentialsSchema.Type;

/** A caller-defined tool. `inputSchema` is a JSON Schema object, passed to the model verbatim. */
export const inferenceToolSchema = Schema.Struct({
  name: NonEmptyString,
  description: Schema.optional(Schema.String),
  inputSchema: Schema.Unknown,
});
export type InferenceTool = typeof inferenceToolSchema.Type;

/** The caller's result for one parked tool call, keyed by the server-minted `toolCallId`. */
export const inferenceToolResultSchema = Schema.Struct({
  toolCallId: NonEmptyString,
  content: Schema.String,
  isError: Schema.optional(Schema.Boolean),
});
export type InferenceToolResult = typeof inferenceToolResultSchema.Type;

/**
 * One respond call, in one of two shapes:
 *
 * - NEW exchange: `credentials` + `prompt` (plus optional `system`/`model`/`tools`/
 *   `responseFormat`/`maxTurns`). `sessionId`/`toolResults` must be absent.
 * - CONTINUATION: `sessionId` + `toolResults` for the previous turn's tool calls. The session was
 *   authenticated when it started; credential fields must be absent.
 */
export const inferenceRespondRequestSchema = Schema.Struct({
  ownerUserId: PersonId,
  credentials: Schema.optional(inferenceCredentialsSchema),
  prompt: Schema.optional(Schema.String.check(Schema.isNonEmpty())),
  system: Schema.optional(Schema.String),
  /** Model override passed to the official runtime verbatim (defaults to the runtime's default). */
  model: Schema.optional(NonEmptyString),
  /** Upper bound on agentic turns within one exchange (default 16). Claude-only; ignored by the others. */
  maxTurns: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isBetween({ minimum: 1, maximum: 64 })),
  ),
  tools: Schema.optional(Schema.Array(inferenceToolSchema).check(Schema.isMaxLength(32))),
  /**
   * Structured-output option: instructs the model to answer as JSON (conforming to `schema` when
   * given) and parses the final text; the parsed value arrives as the text turn's `json` field.
   * Best-effort — when the text does not parse, `json` is absent and `text` still carries the raw
   * answer.
   */
  responseFormat: Schema.optional(
    Schema.Struct({
      type: Schema.Literal("json"),
      schema: Schema.optional(Schema.Unknown),
    }),
  ),
  /**
   * Which login a new exchange may run on: `subscription` refuses an account holding an API key
   * (409, `login-not-allowed`, before any provider request); `any` (the default) runs on either.
   * Checked against the account the selection resolved to.
   */
  allowedLogin: Schema.optional(Schema.Literals(["subscription", "any"])),
  sessionId: Schema.optional(NonEmptyString),
  toolResults: Schema.optional(Schema.Array(inferenceToolResultSchema).check(Schema.isNonEmpty())),
});
export type InferenceRespondRequest = typeof inferenceRespondRequestSchema.Type;

/** A tool call the model made; the caller executes it and posts the result back. */
export const inferenceToolCallSchema = Schema.Struct({
  toolCallId: NonEmptyString,
  name: NonEmptyString,
  input: Schema.Unknown,
});
export type InferenceToolCall = typeof inferenceToolCallSchema.Type;

/** The assistant turn: either the final text (with optional parsed `json`) or pending tool calls. */
export const inferenceTurnSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("text"),
    text: Schema.String,
    json: Schema.optional(Schema.Unknown),
  }),
  Schema.Struct({
    type: Schema.Literal("toolCalls"),
    calls: Schema.Array(inferenceToolCallSchema),
  }),
]);
export type InferenceTurn = typeof inferenceTurnSchema.Type;

export const inferenceUsageSchema = Schema.Struct({
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
});
export type InferenceUsage = typeof inferenceUsageSchema.Type;

/**
 * The login an exchange runs on, fixed when it starts: every continuation runs on it and is judged
 * by it, even after the account is reconnected. `revision` is the account's credential revision at
 * the start.
 */
export const inferenceReceiptSchema = Schema.Struct({
  accountId: NonEmptyString,
  revision: Schema.Number.check(Schema.isInt()),
  login: connectedAccountLoginClassSchema,
});
export type InferenceReceipt = typeof inferenceReceiptSchema.Type;

export const inferenceRespondResponseSchema = Schema.Struct({
  sessionId: NonEmptyString,
  turn: inferenceTurnSchema,
  /** Usage for the exchange so far; present on the final (text) turn. */
  usage: Schema.optional(inferenceUsageSchema),
  /** The exchange's login. Absent from a control plane that predates receipts. */
  receipt: Schema.optional(inferenceReceiptSchema),
});
export type InferenceRespondResponse = typeof inferenceRespondResponseSchema.Type;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** On an error after the account was resolved: the exchange's login. */
const errorReceipt = Schema.optional(inferenceReceiptSchema);

/**
 * A budget refused the exchange (429): the same `BudgetExceededError` every other route answers,
 * plus the exchange's login when the refusal came after the account was resolved (the owner's
 * launch budget). The daily token budget refuses before any account is read, so it has none.
 */
export class InferenceBudgetExceededError extends Schema.TaggedError<InferenceBudgetExceededError>(
  "InferenceBudgetExceededError",
)(
  "BudgetExceededError",
  { ...budgetExceededFields, receipt: errorReceipt },
  { httpApiStatus: 429 },
) {
  get isRetryable(): true {
    return true;
  }

  get retryAfter(): Duration.Duration {
    return Duration.seconds(this.retryAfterSeconds);
  }
}

export class InferenceBadRequestError extends Schema.TaggedError<InferenceBadRequestError>()(
  "InferenceBadRequestError",
  { message: Schema.String, receipt: errorReceipt },
  { httpApiStatus: 400 },
) {}

/** Unknown account/profile (uniform for foreign owners) or an expired/unknown inference session. */
export class InferenceNotFoundError extends Schema.TaggedError<InferenceNotFoundError>()(
  "InferenceNotFoundError",
  { message: Schema.String, receipt: errorReceipt },
  { httpApiStatus: 404 },
) {}

/**
 * The selected account exists but is not usable: its status is "invalid" (reconnect it), or the
 * provider refused it. `code`, when set:
 *
 * - `connected-account-unsupported`: a login this control plane cannot run on (from a control plane
 *   that predates Claude API keys in inference).
 * - `connected-account-refused`: the provider refused an API key with a 401; the account is now
 *   invalid.
 * - `connected-account-superseded`: the provider refused an API key with a 401, but the account
 *   changed after the exchange started (`receipt.revision` is older), so nothing was marked.
 * - `login-not-allowed`: the request's `allowedLogin` is `subscription` and the account holds an
 *   API key; nothing was sent to the provider.
 */
export class InferenceConflictError extends Schema.TaggedError<InferenceConflictError>()(
  "InferenceConflictError",
  {
    message: Schema.String,
    code: Schema.optional(
      Schema.Literals([
        "connected-account-unsupported",
        "connected-account-refused",
        "connected-account-superseded",
        "login-not-allowed",
      ]),
    ),
    receipt: errorReceipt,
  },
  { httpApiStatus: 409 },
) {}

export class InferenceUnavailableError extends Schema.TaggedError<InferenceUnavailableError>()(
  "InferenceUnavailableError",
  { message: Schema.String },
  { httpApiStatus: 503 },
) {
  get isRetryable(): true {
    return true;
  }
}

export class InferenceInternalServerError extends Schema.TaggedError<InferenceInternalServerError>()(
  "InferenceInternalServerError",
  { message: Schema.String, receipt: errorReceipt },
  { httpApiStatus: 500 },
) {
  get isRetryable(): true {
    return true;
  }
}

// ---------------------------------------------------------------------------------------------
// Group
// ---------------------------------------------------------------------------------------------

export const InferenceGroup = HttpApiGroup.make("inference")
  .add(
    HttpApiEndpoint.post("respond", "/respond", {
      payload: inferenceRespondRequestSchema,
      success: inferenceRespondResponseSchema.pipe(HttpApiSchema.status(200)),
      error: [
        InferenceBudgetExceededError,
        InferenceBadRequestError,
        InferenceNotFoundError,
        InferenceConflictError,
        InferenceUnavailableError,
        InferenceInternalServerError,
      ],
    }),
  )
  .annotate(
    OpenApi.Description,
    "Inference on connected accounts, via the official agent SDKs — never raw model-API calls.",
  );
