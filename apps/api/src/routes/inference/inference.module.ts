/**
 * Inference route handlers — inference on connected accounts, via the official agent SDKs.
 *
 * Flow (design doc §9): resolve the caller's account REFERENCE (same shape and ownership semantics
 * as workspace creation), decrypt the stored credential, hand it to the provider's engine —
 * {@link InferenceEngine} (the official Claude Agent SDK) for claude accounts,
 * {@link CodexInferenceEngine} (the official Codex CLI) for codex accounts,
 * {@link AntigravityInferenceEngine} (the official `agy` CLI) for antigravity accounts — and stamp
 * `last_used_at`, the same per-account attribution workspace injection does.
 */
import {
  BudgetExceededError,
  InferenceBadRequestError,
  InferenceBudgetExceededError,
  InferenceConflictError,
  InferenceInternalServerError,
  InferenceNotFoundError,
  InferenceUnavailableError,
  endpointHostOf,
  type InferenceReceipt,
  type InferenceRespondRequest,
  type InferenceRespondResponse,
  type InferenceTurn,
} from "@sealant/api-contracts";
import {
  antigravityTokenCopy,
  claudeCredentialsCopy,
  codexLoginFile,
  CredentialCipher,
  extractClaudeOauthCredentials,
  loginClassOf,
  loginClassOfKind,
  parseConnectedAccountKind,
  parseStoredCredential,
  type ProviderCredentialPayload,
  provisionAntigravityHome,
  provisionClaudeConfigDir,
  provisionClaudeKeyDir,
  provisionClaudeTokenDir,
  provisionCodexHome,
  removeAntigravityHome,
  removeClaudeConfigDir,
  removeCodexHome,
} from "@sealant/credentials";
import {
  InferenceUsageRepo,
  ProfileRepo,
  type ConnectedAccount,
  ConnectedAccountSyncRepo,
  ConnectedAccountBindingRepo,
} from "@sealant/db";
import { redactProviderKeys } from "@sealant/observability";
import { Cause, DateTime, Effect, Exit } from "effect";

import { revealed } from "../../config/secrets.js";
import { ApiEnv } from "../../config/service.js";
import { budgetLimits } from "../../services/budget-limits.js";
import { budgetMessage, ceilingDecision, secondsUntilUtcMidnight } from "../../services/budgets.js";
import {
  lookupConnectedAccount,
  missingAccountMessage,
} from "../../services/connected-account-lookup.js";
import { spendOwnerLaunch } from "../../services/owner-budgets.js";
import { internalErrors } from "../internal-error.js";
import { AntigravityInferenceEngine } from "./antigravity-engine/service.js";
import { freshAntigravityLogin, type OpenedAccount } from "./antigravity-login.js";
import {
  InferenceEngine,
  InferenceEngineError,
  type InferenceEngineTurn,
} from "./claude-engine/service.js";
import { CodexInferenceEngine } from "./codex-engine/service.js";
import { openExchange, type Exchange, type ExchangeLogin } from "./exchange.js";
import { redactStrings } from "./support.js";

const toErrorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback;

const { withInternalError } = internalErrors(
  (message) => new InferenceInternalServerError({ message }),
);

/** Same gate as connected-accounts: without the cipher key there are no credentials to resolve. */
const requireCredentialsKey = Effect.gen(function* () {
  const env = yield* ApiEnv;
  const key = revealed(env.SEALANT_CREDENTIALS_KEY)?.trim();
  if (key === undefined || key.length === 0) {
    return yield* new InferenceUnavailableError({
      message: "Inference on connected accounts requires SEALANT_CREDENTIALS_KEY to be configured.",
    });
  }
});

/**
 * The providers that run inference, in the order a profile's bindings are tried: claude first (the
 * one that takes caller tools).
 */
const inferenceProviders = ["claude", "codex", "antigravity"] as const;
type InferenceProvider = (typeof inferenceProviders)[number];

/**
 * Resolve the request's credential selection to a connected account, mirroring the
 * workspace-create semantics: explicit id/name wins over the profile binding; unknown, foreign,
 * wrong-provider, and archived accounts are a uniform 404. Selecting several providers in one
 * exchange is ambiguous (400). A profileId-only selection takes the profile's first usable binding
 * in {@link inferenceProviders} order.
 */
const resolveAccount = (input: {
  readonly ownerUserId: string;
  readonly credentials: NonNullable<InferenceRespondRequest["credentials"]>;
}) =>
  Effect.gen(function* () {
    const credentials = input.credentials;
    const selected = inferenceProviders.flatMap((provider) => {
      const selection = credentials[provider];
      return selection === undefined ? [] : [{ provider, selection }];
    });
    if (selected.length > 1) {
      return yield* new InferenceBadRequestError({
        message:
          "Select one provider per exchange: set only one of credentials.claude, credentials.codex and credentials.antigravity.",
      });
    }

    const resolveExplicit = (provider: InferenceProvider, selection: string) =>
      Effect.gen(function* () {
        const lookup = yield* withInternalError(
          lookupConnectedAccount({ ownerUserId: input.ownerUserId, provider, selection }),
          "Failed to load connected account.",
        );
        if (lookup.kind === "missing") {
          return yield* new InferenceNotFoundError({
            message: missingAccountMessage(provider, selection),
          });
        }
        return lookup.account;
      });

    const [explicit] = selected;
    if (explicit !== undefined) {
      return yield* resolveExplicit(explicit.provider, explicit.selection);
    }
    if (credentials.profileId === undefined) {
      return yield* new InferenceBadRequestError({
        message:
          "Inference requires a connected account: set credentials.claude, credentials.codex or credentials.antigravity (id or name), or credentials.profileId with a binding for one of them.",
      });
    }
    const accounts = yield* ConnectedAccountBindingRepo;
    const profiles = yield* ProfileRepo;
    const profile = yield* withInternalError(
      profiles.getProfileById(credentials.profileId),
      "Failed to load profile.",
    );
    if (profile === undefined || profile.ownerUserId !== input.ownerUserId) {
      return yield* new InferenceNotFoundError({
        message: `Profile not found: ${credentials.profileId}`,
      });
    }
    const bindings = yield* withInternalError(
      accounts.getBindingsForProfileWithAccounts(profile.id),
      "Failed to load profile credential bindings.",
    );
    const account = inferenceProviders
      .map((provider) => bindings.find(({ binding }) => binding.provider === provider)?.account)
      .find((bound) => bound !== undefined && bound.archivedAt === null);
    if (account === undefined) {
      return yield* new InferenceBadRequestError({
        message: `Profile ${credentials.profileId} has no usable claude, codex or antigravity account binding.`,
      });
    }
    return account;
  });

const receiptField = (receipt: InferenceReceipt | undefined) =>
  receipt === undefined ? {} : { receipt };

/** What the account's stored kind says it spends, for an answer before its credential is read. */
const kindReceipt = (account: ConnectedAccount): InferenceReceipt | undefined => {
  const kind = parseConnectedAccountKind(account.kind);
  const login = kind === undefined ? undefined : loginClassOfKind(kind);
  return login === undefined
    ? undefined
    : { accountId: account.id, revision: account.credentialRevision, login };
};

type LoginShape = ExchangeLogin["shape"];

const exchangeLoginOf = (...credential: ProviderCredentialPayload): ExchangeLogin => {
  const [provider, payload] = credential;
  switch (provider) {
    case "codex": {
      return "apiKey" in payload
        ? { shape: "codex-key", ...payload }
        : { shape: "codex-auth-json", authJson: payload.authJson };
    }
    case "claude": {
      if ("apiKey" in payload) return { shape: "claude-key", ...payload };
      if ("token" in payload) return { shape: "claude-setup-token", token: payload.token };
      const extracted = extractClaudeOauthCredentials(payload.credentialsJson);
      if (extracted === undefined) throw new Error("credentials.json payload is unusable");
      return { shape: "claude-session", credentialsJson: payload.credentialsJson, ...extracted };
    }
    case "github": {
      throw new Error("a GitHub login runs no inference");
    }
    case "pi":
    case "opencode":
      throw new Error(`A ${provider} login runs no inference`);
    case "antigravity": {
      return { shape: "antigravity-token", tokenJson: payload.tokenJson };
    }
  }
};

/** The login to run on, and what it spends as `loginClassOf` reads it: the one authority. */
const readLogin = (
  account: ConnectedAccount,
  payloadJson: string,
  receipt: InferenceReceipt | undefined,
) =>
  Effect.try({
    try: () => {
      const credential = parseStoredCredential(account.provider, payloadJson);
      const loginClass = loginClassOf(...credential);
      if (loginClass === undefined) throw new Error("a GitHub login runs no inference");
      return { login: exchangeLoginOf(...credential), loginClass };
    },
    catch: () =>
      new InferenceInternalServerError({
        message: `Stored ${account.provider} credential payload is malformed.`,
        ...receiptField(receipt),
      }),
  });

/**
 * `start` on a private dir it provisions. Once the engine runs, the dir is its session's: on an
 * answer or a typed failure the engine removes it when the session ends, after its CLI exits (a
 * Claude CLI still reads its key file while it shuts down, and a Claude session outlives `start`).
 * Every other exit, an interruption or a defect, may never reach the engine's hook, so the dir is
 * removed here; removing it twice is harmless.
 */
const onPrivateDir = <D, A, E, R>(
  what: string,
  provision: () => D,
  remove: (dir: D) => void | Promise<void>,
  start: (dir: D, onSessionEnd: () => Promise<void>) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.try({
      try: provision,
      catch: (cause) =>
        new InferenceEngineError({
          reason: "engine",
          message: toErrorMessage(cause, `Failed to provision the ${what}.`),
        }),
    }),
    (dir) =>
      start(dir, async () => {
        await remove(dir);
      }),
    (dir, exit) =>
      Exit.isFailure(exit) && (Cause.hasInterrupts(exit.cause) || Cause.hasDies(exit.cause))
        ? Effect.promise(async () => {
            await remove(dir);
          })
        : Effect.void,
  );

const startEngine = (exchange: Exchange, payload: InferenceRespondRequest) =>
  Effect.gen(function* () {
    const { login } = exchange;
    const common = {
      prompt: payload.prompt ?? "",
      ...(payload.system === undefined ? {} : { system: payload.system }),
      ...(payload.model === undefined ? {} : { model: payload.model }),
      ...(payload.responseFormat === undefined ? {} : { responseFormat: payload.responseFormat }),
    };

    if (login.shape === "codex-key" || login.shape === "codex-auth-json") {
      const engine = yield* CodexInferenceEngine;
      return yield* onPrivateDir(
        "codex home dir",
        () =>
          provisionCodexHome({
            authJson: codexLoginFile(
              login.shape === "codex-key" ? { apiKey: login.apiKey } : { authJson: login.authJson },
            ),
          }).codexHome,
        removeCodexHome,
        (codexHome, onSessionEnd) =>
          engine.start({
            ...common,
            codexHome,
            ...(login.shape === "codex-key" && login.baseUrl !== undefined
              ? { endpoint: login.baseUrl }
              : {}),
            redact: exchange.redact,
            onSessionEnd,
          }),
      );
    }

    if (login.shape === "antigravity-token") {
      const engine = yield* AntigravityInferenceEngine;
      return yield* onPrivateDir(
        "antigravity home dir",
        () => provisionAntigravityHome({ tokenJson: antigravityTokenCopy(login.tokenJson) }).home,
        removeAntigravityHome,
        (home, onSessionEnd) =>
          engine.start({ ...common, home, redact: exchange.redact, onSessionEnd }),
      );
    }

    const engine = yield* InferenceEngine;
    const claudeCommon = {
      ...common,
      exchange,
      ...(payload.maxTurns === undefined ? {} : { maxTurns: payload.maxTurns }),
      tools: payload.tools ?? [],
    };
    switch (login.shape) {
      case "claude-setup-token": {
        return yield* onPrivateDir(
          "claude token config dir",
          () => provisionClaudeTokenDir(),
          removeClaudeConfigDir,
          (configDir, onSessionEnd) =>
            engine.start({
              ...claudeCommon,
              auth: { kind: "oauth-token", configDir, oauthToken: login.token },
              onSessionEnd,
            }),
        );
      }
      case "claude-session": {
        return yield* onPrivateDir(
          "claude session config dir",
          () =>
            provisionClaudeConfigDir({
              credentialsJson: claudeCredentialsCopy(login.credentialsJson),
            }).configDir,
          removeClaudeConfigDir,
          (configDir, onSessionEnd) =>
            engine.start({
              ...claudeCommon,
              auth: { kind: "config-dir", configDir },
              onSessionEnd,
            }),
        );
      }
      case "claude-key": {
        return yield* onPrivateDir(
          "claude key dir",
          () => provisionClaudeKeyDir({ apiKey: login.apiKey }),
          ({ configDir }) => removeClaudeConfigDir(configDir),
          ({ configDir, keyPath }, onSessionEnd) =>
            engine.start({
              ...claudeCommon,
              auth: {
                kind: "api-key",
                configDir,
                keyPath,
                ...(login.baseUrl === undefined ? {} : { baseUrl: login.baseUrl }),
              },
              onSessionEnd,
            }),
        );
      }
    }
  });

type AuthReason = "auth-401" | "auth-words";
type KeyLogin = Extract<ExchangeLogin, { readonly shape: "claude-key" | "codex-key" }>;

const marksInvalidOn: Record<LoginShape, readonly AuthReason[]> = {
  "claude-key": ["auth-401"],
  "codex-key": [],
  "claude-setup-token": ["auth-401", "auth-words"],
  "claude-session": [],
  "codex-auth-json": [],
  "antigravity-token": [],
};

type Invalidation = "marked" | "superseded" | "unmarked";

const invalidate = (exchange: Exchange, reason: AuthReason) =>
  marksInvalidOn[exchange.login.shape].includes(reason)
    ? Effect.flatMap(ConnectedAccountSyncRepo, (accounts) =>
        accounts
          .markInvalid({ id: exchange.receipt.accountId, revision: exchange.receipt.revision })
          .pipe(
            Effect.map((marked): Invalidation => (marked === undefined ? "superseded" : "marked")),
            Effect.catch((error) =>
              Effect.logWarning(
                `Failed to mark connected account ${exchange.receipt.accountId} invalid after the provider refused it.`,
                Cause.fail(error),
              ).pipe(Effect.as<Invalidation>("unmarked")),
            ),
          ),
      )
    : Effect.succeed<Invalidation>("unmarked");

const keyRefusal = (login: KeyLogin, invalidation: Invalidation, detail: string) => {
  const provider =
    login.baseUrl !== undefined
      ? `the endpoint at ${endpointHostOf(login.baseUrl)}`
      : login.shape === "claude-key"
        ? "Anthropic"
        : "OpenAI";
  const key = `Your ${login.shape === "claude-key" ? "Claude" : "Codex"} API key ····${login.apiKey.slice(-4)}`;
  switch (invalidation) {
    case "marked": {
      return {
        message: `${key} was refused by ${provider}. It is marked invalid; connect a new key.`,
        code: "connected-account-refused",
      } as const;
    }
    case "superseded": {
      return {
        message: `${key} was refused by ${provider}. The account changed after this exchange started, so it is not marked invalid.`,
        code: "connected-account-superseded",
      } as const;
    }
    case "unmarked": {
      return {
        message: `${key} was not accepted by ${provider}. It is not marked invalid; if the key was revoked, connect a new one. (${detail})`,
      } as const;
    }
  }
};

const authFailure = (exchange: Exchange, reason: AuthReason, detail: string) =>
  Effect.gen(function* () {
    const invalidation = yield* invalidate(exchange, reason);
    const { login, receipt } = exchange;
    switch (login.shape) {
      case "claude-key":
      case "codex-key": {
        return new InferenceConflictError({ ...keyRefusal(login, invalidation, detail), receipt });
      }
      case "claude-session": {
        return new InferenceConflictError({
          message:
            "The Claude login did not authenticate. The platform refreshes it on a schedule, so this usually means the login itself was ended (signed out elsewhere, or revoked) — reconnect Claude.",
          receipt,
        });
      }
      case "codex-auth-json": {
        return new InferenceConflictError({
          message:
            "The Codex login did not authenticate. The platform refreshes it on a schedule, so this usually means the login itself was ended (signed out elsewhere, or revoked) — reconnect Codex.",
          receipt,
        });
      }
      case "antigravity-token": {
        return new InferenceConflictError({
          message:
            "The Antigravity login did not authenticate. The platform refreshes it before it expires, so this usually means the login itself was ended (signed out elsewhere, or revoked) — reconnect Antigravity.",
          receipt,
        });
      }
      case "claude-setup-token": {
        return new InferenceConflictError({
          message: `The connected account was rejected by the provider — reconnect it. (${detail})`,
          receipt,
        });
      }
    }
  });

const redacting =
  (exchange: Exchange) =>
  (text: string): string =>
    redactProviderKeys(exchange.redact(text));

type RespondFailure =
  | BudgetExceededError
  | InferenceBudgetExceededError
  | InferenceBadRequestError
  | InferenceNotFoundError
  | InferenceConflictError
  | InferenceUnavailableError
  | InferenceInternalServerError;

/** A failure leaves redacted, with `receipt` when it has none of its own. */
const redactFailure =
  (redact: (text: string) => string, receipt?: InferenceReceipt) =>
  (failure: RespondFailure): RespondFailure => {
    const message = redact(failure.message);
    const answered = receiptField(
      failure instanceof BudgetExceededError || failure instanceof InferenceUnavailableError
        ? receipt
        : (failure.receipt ?? receipt),
    );
    if (failure instanceof InferenceConflictError) {
      return new InferenceConflictError({
        message,
        ...answered,
        ...(failure.code === undefined ? {} : { code: failure.code }),
      });
    }
    if (failure instanceof InferenceBadRequestError) {
      return new InferenceBadRequestError({ message, ...answered });
    }
    if (failure instanceof InferenceNotFoundError) {
      return new InferenceNotFoundError({ message, ...answered });
    }
    if (failure instanceof InferenceInternalServerError) {
      return new InferenceInternalServerError({ message, ...answered });
    }
    if (failure instanceof InferenceUnavailableError) {
      return new InferenceUnavailableError({ message });
    }
    return new InferenceBudgetExceededError({
      message,
      budget: failure.budget,
      limit: failure.limit,
      retryAfterSeconds: failure.retryAfterSeconds,
      ...answered,
    });
  };

/**
 * Everything an exchange answers, success or failure, leaves with its login's secrets and its
 * endpoint's URL redacted, and every failure carries the exchange's receipt.
 */
const withinExchange = <A, R>(exchange: Exchange, effect: Effect.Effect<A, RespondFailure, R>) =>
  effect.pipe(Effect.mapError(redactFailure(redacting(exchange), exchange.receipt)));

const answerTurn = (
  exchange: Exchange,
  engineTurn: InferenceEngineTurn,
): InferenceRespondResponse => {
  const redact = redacting(exchange);
  const turn: InferenceTurn =
    engineTurn.turn.type === "done"
      ? {
          type: "text",
          text: redact(engineTurn.turn.text),
          ...(engineTurn.turn.json === undefined
            ? {}
            : { json: redactStrings(engineTurn.turn.json, redact) }),
        }
      : {
          type: "toolCalls",
          calls: engineTurn.turn.calls.map((call) => ({
            toolCallId: call.toolCallId,
            name: redact(call.name),
            input: redactStrings(call.input, redact),
          })),
        };
  return {
    sessionId: engineTurn.sessionId,
    turn,
    ...(engineTurn.turn.type === "done" && engineTurn.turn.usage !== undefined
      ? { usage: engineTurn.turn.usage }
      : {}),
    receipt: exchange.receipt,
  };
};

const failTurn = (exchange: Exchange, raw: InferenceEngineError) =>
  Effect.gen(function* () {
    const { receipt } = exchange;
    const { message } = raw;
    switch (raw.reason) {
      case "session-not-found": {
        return yield* new InferenceNotFoundError({ message, receipt });
      }
      case "bad-tool-result": {
        return yield* new InferenceBadRequestError({ message, receipt });
      }
      case "timeout":
      case "engine": {
        return yield* new InferenceInternalServerError({ message, receipt });
      }
      case "auth-401":
      case "auth-words": {
        const refusal = yield* authFailure(exchange, raw.reason, message);
        return yield* refusal;
      }
    }
  });

const settleTurn = <R>(
  exchange: Exchange,
  turn: Effect.Effect<InferenceEngineTurn, InferenceEngineError, R>,
) =>
  turn.pipe(
    Effect.catch((error) => failTurn(exchange, error)),
    Effect.map((engineTurn) => answerTurn(exchange, engineTurn)),
  );

const continueExchange = (
  payload: InferenceRespondRequest & { readonly sessionId: string },
  toolResults: NonNullable<InferenceRespondRequest["toolResults"]>,
) =>
  Effect.gen(function* () {
    const engine = yield* InferenceEngine;
    const exchange = engine.exchange(payload.sessionId);
    // Another owner's session answers exactly like one that does not exist.
    if (exchange === undefined || exchange.ownerUserId !== payload.ownerUserId) {
      return yield* new InferenceNotFoundError({
        message: `Inference session not found (or expired): ${payload.sessionId}. Start the exchange over.`,
      });
    }
    return yield* withinExchange(
      exchange,
      settleTurn(exchange, engine.continueSession({ sessionId: payload.sessionId, toolResults })),
    );
  });

const startExchange = (payload: InferenceRespondRequest) =>
  Effect.gen(function* () {
    yield* requireCredentialsKey;
    if (payload.credentials === undefined) {
      return yield* new InferenceBadRequestError({
        message: "A new exchange requires credentials (a connected-account reference).",
      });
    }

    const resolvedAccount = yield* resolveAccount({
      ownerUserId: payload.ownerUserId,
      credentials: payload.credentials,
    });

    const resolved = kindReceipt(resolvedAccount);

    // Inference IS the credential use — a non-active account is a hard error either way.
    if (resolvedAccount.status !== "active") {
      return yield* new InferenceConflictError({
        message: `Connected ${resolvedAccount.provider} account "${resolvedAccount.name}" is invalid — reconnect it.`,
        ...receiptField(resolved),
      });
    }

    const cipher = yield* CredentialCipher;
    const open = (account: ConnectedAccount) =>
      cipher.decrypt(account.encryptedPayload).pipe(
        Effect.map((payloadJson): OpenedAccount => ({ account, payloadJson })),
        Effect.mapError(
          (error) =>
            new InferenceInternalServerError({
              message: toErrorMessage(error, "Failed to decrypt the connected account credential."),
              ...receiptField(resolved),
            }),
        ),
      );
    const opened = yield* open(resolvedAccount);
    const { account, payloadJson } =
      resolvedAccount.provider === "antigravity"
        ? yield* freshAntigravityLogin(opened, open).pipe(
            Effect.mapError(redactFailure((text) => text, resolved)),
          )
        : opened;
    const { login, loginClass } = yield* readLogin(account, payloadJson, resolved);
    const exchange = openExchange({
      ownerUserId: payload.ownerUserId,
      receipt: { accountId: account.id, revision: account.credentialRevision, login: loginClass },
      login,
    });
    return yield* withinExchange(exchange, runExchange(exchange, account, payload));
  });

const runExchange = (
  exchange: Exchange,
  account: ConnectedAccount,
  payload: InferenceRespondRequest,
) =>
  Effect.gen(function* () {
    if (payload.allowedLogin === "subscription" && exchange.receipt.login === "api-key") {
      return yield* new InferenceConflictError({
        message: `Connected ${account.provider} account "${account.name}" holds an API key, and this request allows only a subscription. Nothing was sent to ${account.provider === "claude" ? "Anthropic" : "OpenAI"}.`,
        code: "login-not-allowed",
        receipt: exchange.receipt,
      });
    }

    if (account.provider !== "claude" && (payload.tools ?? []).length > 0) {
      return yield* new InferenceBadRequestError({
        message: `${account.provider === "codex" ? "Codex" : "Antigravity"} inference does not support caller-defined tools yet — run tool exchanges on a claude connected account.`,
        receipt: exchange.receipt,
      });
    }

    yield* spendOwnerLaunch(payload.ownerUserId);

    // Attribute the use exactly like workspace injection does — best-effort, never fails the call.
    const accounts = yield* ConnectedAccountSyncRepo;
    const lastUsedAt = yield* DateTime.nowAsDate;
    yield* accounts.updateSyncState({ id: account.id, lastUsedAt }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          `Failed to stamp last_used_at for connected account ${account.id}; continuing.`,
          Cause.fail(error),
        ),
      ),
      Effect.asVoid,
    );

    return yield* settleTurn(exchange, startEngine(exchange, payload));
  });

const respondUnmetered = (payload: InferenceRespondRequest) =>
  Effect.gen(function* () {
    const isNew = payload.prompt !== undefined;
    const isContinuation = payload.sessionId !== undefined || payload.toolResults !== undefined;
    if (isNew === isContinuation) {
      return yield* new InferenceBadRequestError({
        message:
          "Send either a new exchange (credentials + prompt) or a continuation (sessionId + toolResults), not both or neither.",
      });
    }
    if (!isContinuation) {
      return yield* startExchange(payload);
    }
    const { sessionId, toolResults } = payload;
    if (sessionId === undefined || toolResults === undefined) {
      return yield* new InferenceBadRequestError({
        message: "A continuation requires both sessionId and toolResults.",
      });
    }
    return yield* continueExchange({ ...payload, sessionId }, toolResults);
  }).pipe(Effect.mapError(redactFailure(redactProviderKeys)));

const utcDay = (now: Date): string => now.toISOString().slice(0, 10);

/**
 * `respond`, inside the owner's budgets (CORE-04). A new exchange needs room in the owner's daily
 * token budget, and spends one launch once nothing refuses it; a continuation belongs to an
 * exchange already admitted, so it is never refused half-way. Usage is recorded when a turn
 * reports it. Recording is best-effort: a failed write is logged and the answer the owner paid for
 * is still returned, so the budget can under-count after a database fault and never over-refuses
 * because of one.
 */
export const respond = Effect.fn("sealant.inference.respond")(function* (
  payload: InferenceRespondRequest,
) {
  const usage = yield* InferenceUsageRepo;
  const now = yield* DateTime.nowAsDate;
  // Only a well-formed new exchange is metered: a malformed request spends nothing.
  const opensExchange =
    payload.prompt !== undefined &&
    payload.sessionId === undefined &&
    payload.toolResults === undefined;
  if (opensExchange) {
    const limit = (yield* budgetLimits).ownerInferenceTokensPerDay;
    if (limit > 0) {
      const spent = yield* usage
        .tokensOn(payload.ownerUserId, utcDay(now))
        .pipe(
          Effect.mapError(
            () => new InferenceInternalServerError({ message: "Failed to read inference usage." }),
          ),
        );
      const decision = ceilingDecision(
        "ownerInferenceTokensPerDay",
        spent,
        limit,
        secondsUntilUtcMidnight(now),
      );
      if (!decision.allowed) {
        return yield* new InferenceBudgetExceededError({
          message: budgetMessage(decision),
          budget: decision.budget,
          limit: decision.limit,
          retryAfterSeconds: decision.retryAfterSeconds,
        });
      }
    }
  }

  const response = yield* respondUnmetered(payload);

  if (response.usage !== undefined) {
    yield* usage
      .record({
        ownerUserId: payload.ownerUserId,
        day: utcDay(yield* DateTime.nowAsDate),
        inputTokens: response.usage.inputTokens,
        outputTokens: response.usage.outputTokens,
      })
      .pipe(
        Effect.catch((error) =>
          Effect.logWarning(
            "Failed to record inference usage; the daily budget under-counts.",
            Cause.fail(error),
          ),
        ),
      );
  }
  return response;
});
