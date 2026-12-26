/**
 * Routing tests for the inference module: provider resolution (explicit claude/codex/antigravity,
 * ambiguous selections, profile-binding fallback), the tool-less arms' tool rejection and auth
 * policy, the copies the CLIs get, and the wait for a due Antigravity login's refresh — all against
 * stub engines and repos. The API's settings
 * (SEALANT_CREDENTIALS_KEY set) come through a test `ConfigProvider` (`testApiEnv`).
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import {
  InferenceBadRequestError,
  InferenceConflictError,
  InferenceNotFoundError,
  InferenceUnavailableError,
  type InferenceRespondRequest,
} from "@sealant/api-contracts";
import {
  ANTIGRAVITY_TOKEN_REL_PATH,
  CODEX_COPY_REFRESH_TOKEN,
  CredentialCipher,
  CredentialCipherError,
  type CredentialCipherService,
} from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  InferenceUsageRepo,
  ProfileRepo,
  type ConnectedAccount,
  type ConnectedAccountRepoService,
  type ProfileRepoService,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
} from "@sealant/db";
import { connectedAccountRow } from "@sealant/db/testing/rows";
import { parseAppEnv } from "@sealant/validators/env";
import { Cause, Context, Effect, Exit, Fiber, Layer, Logger, Predicate, Scope } from "effect";
import { TestClock } from "effect/testing";

import { TEST_CREDENTIALS_KEY, testApiEnv } from "../../config/api-env.fixture.js";
import { CredentialRefreshPublisherService } from "../../services/control-plane-capabilities/service.js";
import {
  AntigravityInferenceEngine,
  type AntigravityInferenceStartInput,
} from "./antigravity-engine/service.js";
import type {
  InferenceEngineService,
  InferenceEngineTurn,
  InferenceStartInput,
} from "./claude-engine/service.js";
import { InferenceEngine, InferenceEngineError } from "./claude-engine/service.js";
import { CodexInferenceEngine, type CodexInferenceStartInput } from "./codex-engine/service.js";
import { claudeEngineFor, codexEngineFor } from "./engines.fixture.js";
import type { Exchange } from "./exchange.js";
import { startFakeAnthropic, type FakeAnthropic } from "./fake-anthropic.fixture.js";
import { startFakeOpenAi } from "./fake-openai.fixture.js";

let respond: (typeof import("./inference.module.js"))["respond"];
let ownerLaunchWindow: (typeof import("../../services/budget-limits.js"))["ownerLaunchWindow"];
let budgetLimitsOf: (typeof import("../../services/budget-limits.js"))["budgetLimitsOf"];
let InferenceHandlers: (typeof import("./inference.http-api.js"))["InferenceHandlers"];
let serveControlPlane: (typeof import("../control-plane.fixture.js"))["serveControlPlane"];

beforeAll(async () => {
  ({ respond } = await import("./inference.module.js"));
  ({ ownerLaunchWindow, budgetLimitsOf } = await import("../../services/budget-limits.js"));
  ({ InferenceHandlers } = await import("./inference.http-api.js"));
  ({ serveControlPlane } = await import("../control-plane.fixture.js"));
});

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const codexAuthJson = JSON.stringify({
  tokens: { access_token: "at-codex", refresh_token: "rt-codex", id_token: "idt-codex" },
  last_refresh: "2026-07-01T00:00:00.000Z",
  auth_mode: "chatgpt",
});

const claudeCredentialsJson = JSON.stringify({
  claudeAiOauth: { accessToken: "at-claude", refreshToken: "rt-claude", expiresAt: 1_750_000_000 },
});

const account = (overrides: Partial<ConnectedAccount>): ConnectedAccount =>
  connectedAccountRow({
    id: "cacc_test",
    ownerUserId: "usr_1",
    provider: "codex",
    name: "default",
    kind: "auth-json",
    status: "active",
    encryptedPayload: `sealed:${JSON.stringify({ authJson: codexAuthJson })}`,
    encryptionKeyId: "k-test",
    payloadSha256: "sha",
    metadata: { lastRefresh: "2026-07-01T00:00:00.000Z" },
    createdAt: new Date("2026-06-01T00:00:00.000Z"),
    updatedAt: new Date("2026-06-01T00:00:00.000Z"),
    lastUsedAt: null,
    lastSyncedAt: null,
    invalidAt: null,
    archivedAt: null,
    credentialRevision: 1,
    ...overrides,
  });

const codexAccount = account({ provider: "codex", id: "cacc_codex" });
const claudeAccount = account({
  provider: "claude",
  id: "cacc_claude",
  kind: "credentials-json",
  encryptedPayload: `sealed:${JSON.stringify({ credentialsJson: claudeCredentialsJson })}`,
});

const codexKey = "sk-proj-FAKEcodexkeyforthetests0000wxyz";
const codexKeyAccount = account({
  provider: "codex",
  id: "cacc_codex_key",
  kind: "api-key",
  encryptedPayload: `sealed:${JSON.stringify({ apiKey: codexKey })}`,
  metadata: { tokenSuffix: "wxyz" },
});
const claudeKey = "sk-ant-api03-FAKEclaudekeyforthetests000000wxyz";
const claudeKeyAccount = account({
  provider: "claude",
  id: "cacc_claude_key",
  kind: "api-key",
  encryptedPayload: `sealed:${JSON.stringify({ apiKey: claudeKey })}`,
});

const MINUTE = 60_000;
/** An Antigravity login whose access token expires this long after the test clock's start (0). */
const antigravityTokenJson = (expiresInMs: number, token: Record<string, string> = {}) =>
  JSON.stringify({
    token: {
      access_token: "at-antigravity",
      refresh_token: "rt-antigravity",
      token_type: "Bearer",
      expiry: new Date(expiresInMs).toISOString(),
      ...token,
    },
    auth_method: "consumer",
  });
const antigravityAccountOn = (tokenJson: string, overrides: Partial<ConnectedAccount> = {}) =>
  account({
    provider: "antigravity",
    id: "cacc_antigravity",
    kind: "antigravity-token",
    encryptedPayload: `sealed:${JSON.stringify({ tokenJson })}`,
    metadata: {},
    ...overrides,
  });
const antigravityAccount = antigravityAccountOn(antigravityTokenJson(50 * MINUTE));

interface AccountsStubOptions {
  readonly byName?: Record<string, ConnectedAccount | undefined>;
  readonly defaults?: Record<string, ConnectedAccount | undefined>;
  readonly bindings?: readonly { binding: { provider: string }; account: ConnectedAccount }[];
}

const accountsStub = (options: AccountsStubOptions = {}) => ({
  getById: vi.fn((id: string) =>
    Effect.succeed(
      [codexAccount, claudeAccount, codexKeyAccount, claudeKeyAccount, antigravityAccount].find(
        (candidate) => candidate.id === id,
      ) ?? undefined,
    ),
  ),
  getByOwnerProviderName: vi.fn((input: { provider: string; name: string }) =>
    Effect.succeed(options.byName?.[`${input.provider}:${input.name}`]),
  ),
  getDefault: vi.fn((input: { provider: string }) =>
    Effect.succeed(options.defaults?.[input.provider]),
  ),
  getBindingsForProfileWithAccounts: vi.fn(() => Effect.succeed(options.bindings ?? [])),
  updateSyncState: vi.fn(() => Effect.succeed(undefined)),
  markInvalid: vi.fn(
    (_input: {
      id: string;
      revision?: number;
    }): Effect.Effect<ConnectedAccount | undefined, Error> =>
      Effect.succeed({ ...codexAccount, status: "invalid" }),
  ),
  replacePayload: vi.fn(() => Effect.succeed(undefined)),
});

const profilesStub = () => ({
  getProfileById: vi.fn((id: string) =>
    Effect.succeed(id === "prof_1" ? { id: "prof_1", ownerUserId: "usr_1" } : undefined),
  ),
});

const doneTurn = (text: string): InferenceEngineTurn => ({
  sessionId: "inf_stub",
  turn: { type: "done", text, usage: { inputTokens: 1, outputTokens: 1 } },
});

const endingWith = (turn: InferenceEngineTurn) =>
  vi.fn((start: InferenceStartInput) =>
    Effect.promise(async () => {
      await start.onSessionEnd?.();
      return turn;
    }),
  );

const makeLayers = (input: {
  readonly accounts: ReturnType<typeof accountsStub>;
  readonly codexStart?: (start: CodexInferenceStartInput) => Promise<InferenceEngineTurn>;
  readonly antigravityStart?: (
    start: AntigravityInferenceStartInput,
  ) => Effect.Effect<InferenceEngineTurn, InferenceEngineError>;
  /** What the worker does when it is asked to refresh a login. */
  readonly refresh?: () => void;
}) => {
  const recorded: Array<{
    readonly ownerUserId: string;
    readonly inputTokens: number;
    readonly outputTokens: number;
  }> = [];
  const claudeStart = endingWith(doneTurn("claude answer"));
  const codexStart = vi.fn((startInput: CodexInferenceStartInput) =>
    (input.codexStart === undefined
      ? Effect.succeed(doneTurn("codex answer"))
      : Effect.tryPromise({
          try: () => input.codexStart!(startInput),
          catch: (error) =>
            error instanceof InferenceEngineError
              ? error
              : new InferenceEngineError({ reason: "engine", message: String(error) }),
        })
    ).pipe(Effect.ensuring(Effect.promise(async () => startInput.onSessionEnd?.()))),
  );

  const antigravityStart = vi.fn((startInput: AntigravityInferenceStartInput) =>
    (input.antigravityStart?.(startInput) ?? Effect.succeed(doneTurn("antigravity answer"))).pipe(
      Effect.ensuring(Effect.promise(async () => startInput.onSessionEnd?.())),
    ),
  );
  const refreshRequests: string[] = [];

  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vi.fn spies whose answers each case swaps (partial rows, plain errors); typing them would rewrite every case.
  const accounts = input.accounts as unknown as ConnectedAccountRepoService &
    ConnectedAccountSyncRepoService &
    ConnectedAccountBindingRepoService;
  const serviceLayer = Layer.mergeAll(
    testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
    Layer.succeed(ConnectedAccountRepo, accounts),
    Layer.succeed(ConnectedAccountSyncRepo, accounts),
    Layer.succeed(ConnectedAccountBindingRepo, accounts),
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- vi.fn spies whose answers each case swaps (partial rows, plain errors); typing them would rewrite every case.
    Layer.succeed(ProfileRepo, profilesStub() as unknown as ProfileRepoService),
    Layer.succeed(CredentialCipher, fakeCipher),
    Layer.succeed(
      InferenceEngine,
      stubEngine({
        start: claudeStart,
        continueSession: vi.fn(() =>
          Effect.fail(
            new InferenceEngineError({ reason: "session-not-found", message: "no session" }),
          ),
        ),
      }),
    ),
    Layer.succeed(CodexInferenceEngine, { start: codexStart }),
    Layer.succeed(AntigravityInferenceEngine, { start: antigravityStart }),
    Layer.succeed(CredentialRefreshPublisherService, {
      publishRefreshRequested: ({ connectedAccountId }) =>
        Effect.sync(() => {
          refreshRequests.push(connectedAccountId);
          input.refresh?.();
        }),
    }),
    Layer.succeed(InferenceUsageRepo, {
      tokensOn: () => Effect.succeed(0),
      record: (usage) =>
        Effect.sync(() => {
          recorded.push(usage);
        }),
    }),
  );

  const engines = { claudeStart, codexStart, antigravityStart };
  return { layer: serviceLayer, engines, recorded, refreshRequests };
};

/** An engine stub that, like the live engine, holds each started exchange under its session. */
const stubEngine = (
  engine: Pick<InferenceEngineService, "start" | "continueSession">,
): InferenceEngineService => {
  const exchanges = new Map<string, Exchange>();
  return {
    exchange: (sessionId) => exchanges.get(sessionId),
    start: (input) =>
      engine
        .start(input)
        .pipe(
          Effect.tap((turn) => Effect.sync(() => exchanges.set(turn.sessionId, input.exchange))),
        ),
    continueSession: engine.continueSession,
  };
};

const newExchange = (overrides: Partial<InferenceRespondRequest>): InferenceRespondRequest => ({
  ownerUserId: "usr_1",
  prompt: "name this session",
  credentials: { codex: "cacc_codex" },
  ...overrides,
});

const continuation = (ownerUserId: string): InferenceRespondRequest => ({
  ownerUserId,
  sessionId: "inf_parked",
  toolResults: [{ toolCallId: "call_1", content: "ok" }],
});

describe("inference.module provider routing", () => {
  it.effect("routes a codex account to the codex engine with model passthrough", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const { layer: serviceLayer, engines } = makeLayers({ accounts });

      const response = yield* respond(newExchange({ model: "lunna", system: "sys" })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(response.turn).toEqual(
        expect.objectContaining({ type: "text", text: "codex answer" }),
      );
      expect(engines.claudeStart).not.toHaveBeenCalled();
      expect(engines.codexStart).toHaveBeenCalledOnce();
      const startInput = engines.codexStart.mock.calls[0]?.[0];
      if (startInput === undefined) throw new Error("the codex engine was not started");
      expect(startInput.model).toBe("lunna");
      expect(startInput.system).toBe("sys");
      expect(startInput.prompt).toBe("name this session");
      // Every token-like value from auth.json is stripped from what the engine reports.
      expect(startInput.redact("at-codex rt-codex idt-codex")).toBe(
        "[redacted] [redacted] [redacted]",
      );
      // The use was attributed exactly like workspace injection.
      expect(accounts.updateSyncState).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cacc_codex", lastUsedAt: expect.any(Date) }),
      );
    }),
  );

  it.effect("still routes claude accounts to the claude engine", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const { layer: serviceLayer, engines } = makeLayers({ accounts });

      const response = yield* respond(newExchange({ credentials: { claude: "cacc_claude" } })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(response.turn).toEqual(expect.objectContaining({ text: "claude answer" }));
      expect(engines.codexStart).not.toHaveBeenCalled();
    }),
  );

  it.effect.each([
    { claude: "cacc_claude", codex: "cacc_codex" },
    { claude: "cacc_claude", antigravity: "cacc_antigravity" },
    { codex: "cacc_codex", antigravity: "cacc_antigravity" },
  ])("rejects selecting more than one provider in one exchange: %o", (credentials) =>
    Effect.gen(function* () {
      const { layer: serviceLayer, engines } = makeLayers({ accounts: accountsStub() });

      const error = yield* Effect.flip(
        respond(newExchange({ credentials })).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toBeInstanceOf(InferenceBadRequestError);
      for (const start of Object.values(engines)) expect(start).not.toHaveBeenCalled();
    }),
  );

  it.effect("rejects caller-defined tools on the codex arm (tool-less v1)", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const { layer: serviceLayer, engines } = makeLayers({ accounts });

      const error = yield* Effect.flip(
        respond(newExchange({ tools: [{ name: "search", inputSchema: { type: "object" } }] })).pipe(
          Effect.provide(serviceLayer),
        ),
      );

      expect(error).toBeInstanceOf(InferenceBadRequestError);
      expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining("tools") }));
      expect(engines.codexStart).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "maps a codex auth failure to a 409 reconnect WITHOUT marking the account invalid",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        const { layer: serviceLayer } = makeLayers({
          accounts,
          codexStart: () =>
            Promise.reject(
              new InferenceEngineError({ reason: "auth-401", message: "401 Unauthorized" }),
            ),
        });

        const error = yield* Effect.flip(
          respond(newExchange({})).pipe(Effect.provide(serviceLayer)),
        );

        expect(error).toBeInstanceOf(InferenceConflictError);
        expect(error).toEqual(
          expect.objectContaining({ message: expect.stringContaining("reconnect") }),
        );
        // auth.json self-refreshes; marking invalid would block workspace launches needlessly.
        expect(accounts.markInvalid).not.toHaveBeenCalled();
      }),
  );

  it.effect("resolves an unknown explicit codex name to a uniform 404", () =>
    Effect.gen(function* () {
      const accounts = accountsStub({ byName: {} });
      const { layer: serviceLayer } = makeLayers({ accounts });

      const error = yield* Effect.flip(
        respond(newExchange({ credentials: { codex: "missing" } })).pipe(
          Effect.provide(serviceLayer),
        ),
      );

      expect(error).toBeInstanceOf(InferenceNotFoundError);
      expect(error).toEqual(expect.objectContaining({ message: expect.stringContaining("codex") }));
    }),
  );

  it.effect("spends the chosen default for `default`, not the account named default", () =>
    Effect.gen(function* () {
      const chosen = { ...codexAccount, name: "work" };
      const named = account({ provider: "codex", id: "cacc_named_default" });
      const accounts = accountsStub({
        byName: { "codex:default": named },
        defaults: { codex: chosen },
      });
      const { layer: serviceLayer } = makeLayers({ accounts });

      yield* respond(newExchange({ credentials: { codex: "default" } })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(accounts.updateSyncState).toHaveBeenCalledWith(
        expect.objectContaining({ id: "cacc_codex" }),
      );
      expect(accounts.updateSyncState).not.toHaveBeenCalledWith(
        expect.objectContaining({ id: "cacc_named_default" }),
      );
    }),
  );

  it.effect("refuses `default` while none is chosen, though an account is named default", () =>
    Effect.gen(function* () {
      const accounts = accountsStub({ byName: { "codex:default": codexAccount } });
      const { layer: serviceLayer } = makeLayers({ accounts });

      const error = yield* Effect.flip(
        respond(newExchange({ credentials: { codex: "default" } })).pipe(
          Effect.provide(serviceLayer),
        ),
      );

      expect(error).toBeInstanceOf(InferenceNotFoundError);
    }),
  );

  it.effect("runs a profile on its claude binding, else codex, else antigravity", () =>
    Effect.gen(function* () {
      const bound = [antigravityAccount, codexAccount, claudeAccount].map((row) => ({
        binding: { provider: row.provider },
        account: row,
      }));
      const answered = (bindings: typeof bound) =>
        respond(newExchange({ credentials: { profileId: "prof_1" } })).pipe(
          Effect.provide(makeLayers({ accounts: accountsStub({ bindings }) }).layer),
          Effect.map((response) => response.turn),
        );

      expect(yield* answered(bound)).toMatchObject({ text: "claude answer" });
      expect(yield* answered(bound.slice(0, 2))).toMatchObject({ text: "codex answer" });
      expect(yield* answered(bound.slice(0, 1))).toMatchObject({ text: "antigravity answer" });
      // An archived binding is passed over, not refused.
      const archived = { ...claudeAccount, archivedAt: new Date(0) };
      expect(
        yield* answered([
          ...bound.slice(0, 1),
          { binding: { provider: "claude" }, account: archived },
        ]),
      ).toMatchObject({ text: "antigravity answer" });
    }),
  );

  it.effect("hands the CLI a copy that cannot refresh, and never writes a rotation back", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      let seen: { refresh_token?: unknown } | undefined;
      let home = "";
      const { layer: serviceLayer } = makeLayers({
        accounts,
        codexStart: async (startInput) => {
          home = startInput.codexHome;
          const written: unknown = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
          const tokens = Predicate.isObject(written) ? written["tokens"] : undefined;
          seen = Predicate.isObject(tokens) ? tokens : undefined;
          // Even a CLI that rewrote the file (it cannot refresh a copy) is never read back.
          writeFileSync(
            join(home, "auth.json"),
            JSON.stringify({ tokens: { access_token: "at-2", refresh_token: "rt-2" } }),
          );
          return doneTurn("ok");
        },
      });

      yield* respond(newExchange({})).pipe(Effect.provide(serviceLayer));

      expect(seen?.refresh_token).toBe(CODEX_COPY_REFRESH_TOKEN);
      expect(accounts.replacePayload).not.toHaveBeenCalled();
      expect(existsSync(home)).toBe(false);
    }),
  );

  it.effect("runs Codex on a key from Codex's own key file in its private home", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      let seen: unknown;
      let home = "";
      const { layer: serviceLayer } = makeLayers({
        accounts,
        codexStart: async (startInput) => {
          home = startInput.codexHome;
          seen = JSON.parse(readFileSync(join(home, "auth.json"), "utf8"));
          return doneTurn("ok");
        },
      });

      yield* respond(newExchange({ credentials: { codex: "cacc_codex_key" } })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(seen).toEqual({ auth_mode: "apikey", OPENAI_API_KEY: codexKey });
      expect(existsSync(home)).toBe(false);
    }),
  );

  it.effect("removes the private dir of a start interrupted before the engine answers", () =>
    Effect.gen(function* () {
      const started: string[] = [];
      const { layer: serviceLayer } = makeLayers({ accounts: accountsStub() });
      const stalled = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        serviceLayer,
        Layer.succeed(
          InferenceEngine,
          stubEngine({
            start: (start) =>
              Effect.sync(() => started.push(start.auth.configDir)).pipe(
                Effect.andThen(Effect.never),
              ),
            continueSession: () =>
              Effect.fail(new InferenceEngineError({ reason: "session-not-found", message: "" })),
          }),
        ),
      );

      yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          respond(newExchange({ credentials: { claude: "cacc_claude_key" } })).pipe(
            Effect.provide(stalled),
          ),
        );
        while (started.length === 0) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
      });

      expect(started).toHaveLength(1);
      expect(existsSync(started[0] ?? "")).toBe(false);
    }),
  );

  it.effect(
    "runs Claude on a key from a private key file the engine reads, removed at the end",
    () =>
      Effect.gen(function* () {
        let seen:
          | { readonly dirMode: number; readonly fileMode: number; readonly key: string }
          | undefined;
        let configDir = "";
        const { layer: serviceLayer } = makeLayers({ accounts: accountsStub() });
        const reading = Layer.mergeAll(
          testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
          serviceLayer,
          Layer.succeed(
            InferenceEngine,
            stubEngine({
              start: (start) =>
                Effect.promise(async () => {
                  if (start.auth.kind !== "api-key") throw new Error("expected api-key auth");
                  configDir = start.auth.configDir;
                  seen = {
                    dirMode: statSync(start.auth.configDir).mode & 0o777,
                    fileMode: statSync(start.auth.keyPath).mode & 0o777,
                    key: readFileSync(start.auth.keyPath, "utf8"),
                  };
                  await start.onSessionEnd?.();
                  return doneTurn("claude answer");
                }),
              continueSession: () =>
                Effect.fail(
                  new InferenceEngineError({ reason: "session-not-found", message: "none" }),
                ),
            }),
          ),
        );

        const response = yield* respond(
          newExchange({ credentials: { claude: "cacc_claude_key" } }),
        ).pipe(Effect.provide(reading));

        expect(response.turn).toEqual(expect.objectContaining({ text: "claude answer" }));
        expect(seen).toEqual({ dirMode: 0o700, fileMode: 0o600, key: claudeKey });
        expect(existsSync(configDir)).toBe(false);
      }),
  );

  it.effect("serves a parked exchange only to the owner who opened it", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const parked: InferenceEngineTurn = {
        sessionId: "inf_parked",
        turn: { type: "toolCalls", calls: [{ toolCallId: "call_1", name: "search", input: {} }] },
      };
      const continued = vi.fn(() => Effect.succeed(doneTurn("finished")));
      const { layer: serviceLayer } = makeLayers({ accounts });
      const withParkedSession = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        serviceLayer,
        Layer.succeed(
          InferenceEngine,
          stubEngine({ start: endingWith(parked), continueSession: continued }),
        ),
      );
      yield* respond(newExchange({ credentials: { claude: "cacc_claude" } })).pipe(
        Effect.provide(withParkedSession),
      );

      const foreign = yield* Effect.flip(
        respond(continuation("usr_other")).pipe(Effect.provide(withParkedSession)),
      );
      expect(foreign).toBeInstanceOf(InferenceNotFoundError);
      // The engine was never asked: the refusal has no effect on the parked session.
      expect(continued).not.toHaveBeenCalled();

      yield* respond(continuation("usr_1")).pipe(Effect.provide(withParkedSession));
      expect(continued).toHaveBeenCalledTimes(1);
    }),
  );

  it.effect("records what an exchange spent against its owner", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer, recorded } = makeLayers({ accounts: accountsStub() });
      yield* respond(newExchange({})).pipe(Effect.provide(serviceLayer));
      expect(recorded).toEqual([
        expect.objectContaining({ ownerUserId: "usr_1", inputTokens: 1, outputTokens: 1 }),
      ]);
    }),
  );
});

/** Runs `effect` while the test clock moves on, as far as a whole refresh wait needs. */
const whileTimePasses = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(effect);
    yield* TestClock.adjust("60 seconds");
    return yield* Fiber.join(fiber);
  });

describe("inference.module on an Antigravity login", () => {
  const antigravityExchange = newExchange({ credentials: { antigravity: "cacc_antigravity" } });

  /** A store whose Antigravity row is `current()`, whichever way it is looked up. */
  const storing = (current: () => ConnectedAccount) => {
    const accounts = accountsStub();
    accounts.getById.mockImplementation(() => Effect.succeed(current()));
    return accounts;
  };

  it.effect("hands the CLI a copy that cannot refresh, in a private home it removes", () =>
    Effect.gen(function* () {
      let seen: unknown;
      let home = "";
      const {
        layer: serviceLayer,
        refreshRequests,
        engines,
      } = makeLayers({
        accounts: accountsStub(),
        antigravityStart: (start) =>
          Effect.sync(() => {
            home = start.home;
            seen = JSON.parse(readFileSync(join(home, ANTIGRAVITY_TOKEN_REL_PATH), "utf8"));
            return doneTurn("named");
          }),
      });

      const response = yield* respond({
        ...antigravityExchange,
        model: "gemini-4-carbon-low",
      }).pipe(Effect.provide(serviceLayer));

      expect(response).toMatchObject({
        turn: { type: "text", text: "named" },
        usage: { inputTokens: 1, outputTokens: 1 },
        receipt: { accountId: "cacc_antigravity", revision: 1, login: "subscription" },
      });
      expect(seen).toMatchObject({ token: { access_token: "at-antigravity" } });
      expect(JSON.stringify(seen)).not.toContain("rt-antigravity");
      expect(existsSync(home)).toBe(false);
      const start = engines.antigravityStart.mock.calls[0]?.[0];
      expect(start?.model).toBe("gemini-4-carbon-low");
      expect(start?.redact("at-antigravity rt-antigravity")).toBe("[redacted] [redacted]");
      // Fifty minutes from its expiry, the login needs no refresh.
      expect(refreshRequests).toEqual([]);
    }),
  );

  it.effect(
    "waits for the worker to refresh a login about to expire, and runs on the new one",
    () =>
      Effect.gen(function* () {
        let current = antigravityAccountOn(antigravityTokenJson(4 * MINUTE));
        let seen = "";
        const { layer: serviceLayer, refreshRequests } = makeLayers({
          accounts: storing(() => current),
          refresh: () => {
            current = antigravityAccountOn(
              antigravityTokenJson(60 * MINUTE, { access_token: "at-refreshed" }),
              { credentialRevision: 2 },
            );
          },
          antigravityStart: (start) =>
            Effect.sync(() => {
              seen = readFileSync(join(start.home, ANTIGRAVITY_TOKEN_REL_PATH), "utf8");
              return doneTurn("named");
            }),
        });

        const response = yield* whileTimePasses(
          respond(antigravityExchange).pipe(Effect.provide(serviceLayer)),
        );

        expect(refreshRequests).toEqual(["cacc_antigravity"]);
        expect(seen).toContain("at-refreshed");
        expect(response.receipt).toMatchObject({ revision: 2 });
      }),
  );

  it.effect("asks to be tried again when the refresh does not come, and starts nothing", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer, engines } = makeLayers({
        accounts: storing(() => antigravityAccountOn(antigravityTokenJson(MINUTE))),
      });

      const error = yield* whileTimePasses(
        Effect.flip(respond(antigravityExchange).pipe(Effect.provide(serviceLayer))),
      );

      expect(error).toBeInstanceOf(InferenceUnavailableError);
      expect(engines.antigravityStart).not.toHaveBeenCalled();
    }),
  );

  it.effect("answers reconnect when Google refuses the refresh", () =>
    Effect.gen(function* () {
      let current = antigravityAccountOn(antigravityTokenJson(MINUTE));
      const { layer: serviceLayer } = makeLayers({
        accounts: storing(() => current),
        refresh: () => {
          current = { ...current, status: "invalid" };
        },
      });

      const error = yield* whileTimePasses(
        Effect.flip(respond(antigravityExchange).pipe(Effect.provide(serviceLayer))),
      );

      expect(error).toBeInstanceOf(InferenceConflictError);
      expect(error).toMatchObject({
        message: expect.stringContaining("Reconnect Antigravity"),
        receipt: { accountId: "cacc_antigravity" },
      });
    }),
  );

  it.effect(
    "answers reconnect at once for a login about to expire that holds no refresh token",
    () =>
      Effect.gen(function* () {
        const ending = antigravityAccountOn(antigravityTokenJson(MINUTE, { refresh_token: "" }));
        const { layer: serviceLayer, refreshRequests } = makeLayers({
          accounts: storing(() => ending),
        });

        const error = yield* Effect.flip(
          respond(antigravityExchange).pipe(Effect.provide(serviceLayer)),
        );

        expect(error).toBeInstanceOf(InferenceConflictError);
        expect(refreshRequests).toEqual([]);
      }),
  );

  it.effect("answers reconnect to a refused login without marking the account invalid", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const { layer: serviceLayer } = makeLayers({
        accounts,
        antigravityStart: () =>
          Effect.fail(
            new InferenceEngineError({ reason: "auth-words", message: "please sign in" }),
          ),
      });

      const error = yield* Effect.flip(
        respond(antigravityExchange).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toBeInstanceOf(InferenceConflictError);
      expect(error).toMatchObject({ message: expect.stringContaining("reconnect Antigravity") });
      // The worker's refresh decides whether the login is over: marking it here would refuse
      // launches on an access token that only expired.
      expect(accounts.markInvalid).not.toHaveBeenCalled();
    }),
  );

  it.effect("refuses caller-defined tools", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer, engines } = makeLayers({ accounts: accountsStub() });

      const error = yield* Effect.flip(
        respond({
          ...antigravityExchange,
          tools: [{ name: "search", inputSchema: { type: "object" } }],
        }).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toBeInstanceOf(InferenceBadRequestError);
      expect(engines.antigravityStart).not.toHaveBeenCalled();
    }),
  );
});

const setupToken = "sk-ant-oat01-FAKEsetuptokenforthetests0000";
const setupTokenAccount = account({
  provider: "claude",
  id: "cacc_claude_token",
  kind: "token",
  encryptedPayload: `sealed:${JSON.stringify({ token: setupToken })}`,
});

const parkedTurn: InferenceEngineTurn = {
  sessionId: "inf_parked",
  turn: { type: "toolCalls", calls: [{ toolCallId: "call_1", name: "search", input: {} }] },
};

const parkingLayers = (
  accounts: ReturnType<typeof accountsStub>,
  continued: () => Effect.Effect<InferenceEngineTurn, InferenceEngineError>,
) => {
  const { layer: serviceLayer } = makeLayers({ accounts });
  return Layer.mergeAll(
    testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
    serviceLayer,
    Layer.succeed(
      InferenceEngine,
      stubEngine({ start: endingWith(parkedTurn), continueSession: vi.fn(continued) }),
    ),
  );
};

describe("inference.module receipts", () => {
  it.effect("answers with the receipt of the login it ran on", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = makeLayers({ accounts: accountsStub() });

      const subscription = yield* respond(
        newExchange({ credentials: { claude: "cacc_claude" } }),
      ).pipe(Effect.provide(serviceLayer));
      const key = yield* respond(newExchange({ credentials: { codex: "cacc_codex_key" } })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(subscription.receipt).toEqual({
        accountId: "cacc_claude",
        revision: 1,
        login: "subscription",
      });
      expect(key.receipt).toEqual({ accountId: "cacc_codex_key", revision: 1, login: "api-key" });
    }),
  );

  it.effect("carries the receipt on a failure after the account was resolved", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = makeLayers({
        accounts: accountsStub(),
        codexStart: () =>
          Promise.reject(new InferenceEngineError({ reason: "engine", message: "boom" })),
      });

      const error = yield* Effect.flip(respond(newExchange({})).pipe(Effect.provide(serviceLayer)));

      expect(error).toMatchObject({
        receipt: { accountId: "cacc_codex", revision: 1, login: "subscription" },
      });
    }),
  );

  it.effect("carries the receipt on every failure before the engine starts", () =>
    Effect.gen(function* () {
      const unusableGrant = account({
        provider: "claude",
        id: "cacc_claude_unusable",
        kind: "credentials-json",
        encryptedPayload: `sealed:${JSON.stringify({ credentialsJson: "{}" })}`,
      });
      const malformed = account({ id: "cacc_codex_malformed", encryptedPayload: "sealed:{" });
      const invalid = { ...claudeKeyAccount, status: "invalid" as const };
      const accounts = accountsStub({
        byName: {
          "claude:unusable": unusableGrant,
          "codex:malformed": malformed,
          "claude:invalid": invalid,
        },
      });
      const { layer: serviceLayer } = makeLayers({ accounts });
      const undecryptable = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        serviceLayer,
        Layer.succeed(CredentialCipher, {
          ...fakeCipher,
          decrypt: () =>
            Effect.fail(new CredentialCipherError({ operation: "decrypt", message: "bad key" })),
        }),
      );
      const failure = (credentials: InferenceRespondRequest["credentials"]) =>
        Effect.flip(respond(newExchange({ credentials })).pipe(Effect.provide(serviceLayer)));

      expect(yield* failure({ claude: "unusable" })).toMatchObject({
        receipt: { accountId: "cacc_claude_unusable", revision: 1, login: "subscription" },
      });
      expect(yield* failure({ codex: "malformed" })).toMatchObject({
        receipt: { accountId: "cacc_codex_malformed", revision: 1, login: "subscription" },
      });
      expect(yield* failure({ claude: "invalid" })).toMatchObject({
        message: expect.stringContaining("reconnect it"),
        receipt: { accountId: "cacc_claude_key", revision: 1, login: "api-key" },
      });
      expect(
        yield* Effect.flip(
          respond(newExchange({ credentials: { codex: "cacc_codex_key" } })).pipe(
            Effect.provide(undecryptable),
          ),
        ),
      ).toMatchObject({
        receipt: { accountId: "cacc_codex_key", revision: 1, login: "api-key" },
      });
    }),
  );

  it("carries the receipt on the 429 of an owner whose launches are spent, over the control plane", async () => {
    const owner = "usr_launches_spent";
    const legacy = account({
      provider: "codex",
      id: "cacc_codex_legacy",
      ownerUserId: owner,
      encryptedPayload: `sealed:${JSON.stringify({
        authJson: JSON.stringify({
          OPENAI_API_KEY: "sk-proj-FAKElegacykeybesidearefresh0000000",
          tokens: { access_token: "at-codex", refresh_token: "rt-codex", id_token: "idt-codex" },
        }),
      })}`,
    });
    const { layer: serviceLayer } = makeLayers({
      accounts: accountsStub({ byName: { "codex:legacy": legacy } }),
    });
    const { handler, dispose } = serveControlPlane({
      groups: ["inference"],
      handlers: InferenceHandlers,
      provides: serviceLayer,
    });
    const send = async (allowedLogin: "subscription" | "any") => {
      const response = await handler(
        new Request("http://localhost/v1/inference/respond", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(
            newExchange({ ownerUserId: owner, credentials: { codex: "legacy" }, allowedLogin }),
          ),
        }),
      );
      return { status: response.status, body: await response.json() };
    };
    const receipt = { accountId: "cacc_codex_legacy", revision: 1, login: "api-key" };

    try {
      expect(await send("subscription")).toMatchObject({
        status: 409,
        body: { code: "login-not-allowed", receipt },
      });
      const launches = budgetLimitsOf(parseAppEnv({})).ownerLaunchesPerMinute;
      expect(launches).toBeGreaterThan(0);
      for (let launch = 0; launch < launches; launch++) {
        expect(await send("any")).toMatchObject({ status: 200, body: { receipt } });
      }
      expect(await send("any")).toMatchObject({
        status: 429,
        body: { _tag: "BudgetExceededError", budget: "ownerLaunchesPerMinute", receipt },
      });
    } finally {
      await dispose();
    }
  });

  it.effect("continues on the start's receipt after a reconnect, without resolving again", () =>
    Effect.gen(function* () {
      let current = setupTokenAccount;
      const accounts = accountsStub();
      accounts.getById.mockImplementation(() => Effect.succeed(current));
      const serviceLayer = parkingLayers(accounts, () => Effect.succeed(doneTurn("finished")));

      const started = yield* respond(
        newExchange({ credentials: { claude: "cacc_claude_token" } }),
      ).pipe(Effect.provide(serviceLayer));
      current = { ...setupTokenAccount, credentialRevision: 2 };
      const lookups = accounts.getById.mock.calls.length;
      const continued = yield* respond(continuation("usr_1")).pipe(Effect.provide(serviceLayer));

      expect(started.receipt).toEqual({
        accountId: "cacc_claude_token",
        revision: 1,
        login: "subscription",
      });
      expect(continued.receipt).toEqual(started.receipt);
      expect(accounts.getById.mock.calls.length).toBe(lookups);
    }),
  );

  it.effect("judges a continuation's auth failure by the start's receipt", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      accounts.getById.mockImplementation(() => Effect.succeed(setupTokenAccount));
      const serviceLayer = parkingLayers(accounts, () =>
        Effect.fail(
          new InferenceEngineError({ reason: "auth-401", message: "authentication_failed" }),
        ),
      );

      yield* respond(newExchange({ credentials: { claude: "cacc_claude_token" } })).pipe(
        Effect.provide(serviceLayer),
      );
      const error = yield* Effect.flip(
        respond(continuation("usr_1")).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toBeInstanceOf(InferenceConflictError);
      expect(error).toMatchObject({ receipt: { accountId: "cacc_claude_token", revision: 1 } });
      expect(accounts.markInvalid).toHaveBeenCalledWith({ id: "cacc_claude_token", revision: 1 });
    }),
  );
});

const guardMarkInvalid = (
  accounts: ReturnType<typeof accountsStub>,
  current: () => ConnectedAccount,
) => {
  accounts.getById.mockImplementation(() => Effect.succeed(current()));
  accounts.markInvalid.mockImplementation((input: { id: string; revision?: number }) =>
    Effect.succeed(
      input.revision === current().credentialRevision
        ? { ...current(), status: "invalid" as const }
        : undefined,
    ),
  );
};

describe("inference.module redaction", () => {
  const leak = "token at-codex beside sk-proj-FAKEsomeoneelseskey00000000";

  it.effect("redacts the login's secrets and provider keys from an answer", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = makeLayers({
        accounts: accountsStub(),
        codexStart: () =>
          Promise.resolve({
            sessionId: "inf_stub",
            turn: { type: "done", text: leak, json: { nested: [leak] } },
          }),
      });

      const response = yield* respond(newExchange({})).pipe(Effect.provide(serviceLayer));

      const text = JSON.stringify(response.turn);
      expect(text).not.toContain("at-codex");
      expect(text).not.toContain("sk-proj-FAKE");
    }),
  );

  it.effect("redacts them from an engine's error", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer } = makeLayers({
        accounts: accountsStub(),
        codexStart: () =>
          Promise.reject(new InferenceEngineError({ reason: "engine", message: leak })),
      });

      const error = yield* Effect.flip(respond(newExchange({})).pipe(Effect.provide(serviceLayer)));

      expect(error).toMatchObject({ message: expect.stringContaining("token [redacted] beside") });
      expect(JSON.stringify(error)).not.toContain("sk-proj-FAKE");
    }),
  );

  it.effect("redacts them from property names and tool names too", () =>
    Effect.gen(function* () {
      const answered = makeLayers({
        accounts: accountsStub(),
        codexStart: () =>
          Promise.resolve({
            sessionId: "inf_stub",
            turn: { type: "done", text: "ok", json: { "at-codex": [{ "at-codex": "at-codex" }] } },
          }),
      });
      const parked = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        makeLayers({ accounts: accountsStub() }).layer,
        Layer.succeed(
          InferenceEngine,
          stubEngine({
            start: endingWith({
              sessionId: "inf_parked",
              turn: {
                type: "toolCalls",
                calls: [{ toolCallId: "call_1", name: "at-claude", input: { "at-claude": 1 } }],
              },
            }),
            continueSession: () =>
              Effect.fail(new InferenceEngineError({ reason: "session-not-found", message: "" })),
          }),
        ),
      );

      const done = yield* respond(newExchange({})).pipe(Effect.provide(answered.layer));
      const calls = yield* respond(newExchange({ credentials: { claude: "cacc_claude" } })).pipe(
        Effect.provide(parked),
      );

      expect(JSON.stringify(done)).not.toContain("at-codex");
      expect(JSON.stringify(calls)).not.toContain("at-claude");
    }),
  );

  it.effect("redacts a key-shaped name or selection from every refusal", () =>
    Effect.gen(function* () {
      const keyName = "sk-ant-api03-FAKEanaccountnamedafterakey000";
      const named = { ...claudeKeyAccount, name: keyName };
      const accounts = accountsStub({
        byName: {
          [`claude:${keyName}`]: named,
          "claude:invalid": { ...named, status: "invalid" },
        },
      });
      const { layer: serviceLayer } = makeLayers({ accounts });
      const refusal = (overrides: Partial<InferenceRespondRequest>) =>
        Effect.flip(respond(newExchange(overrides)).pipe(Effect.provide(serviceLayer)));

      const refusals = [
        yield* refusal({ credentials: { claude: keyName }, allowedLogin: "subscription" }),
        yield* refusal({ credentials: { claude: "invalid" } }),
        yield* refusal({ credentials: { codex: "sk-proj-FAKEaselectionthatisakey000000" } }),
      ];

      expect(refusals.map((error) => JSON.stringify(error))).toEqual([
        expect.stringContaining("login-not-allowed"),
        expect.stringContaining("reconnect it"),
        expect.stringContaining("InferenceNotFoundError"),
      ]);
      for (const error of refusals) {
        expect(JSON.stringify(error)).not.toMatch(/sk-(ant|proj)-/);
      }
    }),
  );
});

describe("inference.module allowedLogin", () => {
  it.effect("runs a subscription when the request allows only a subscription", () =>
    Effect.gen(function* () {
      const { layer: serviceLayer, engines } = makeLayers({ accounts: accountsStub() });

      const response = yield* respond(newExchange({ allowedLogin: "subscription" })).pipe(
        Effect.provide(serviceLayer),
      );

      expect(response.receipt).toMatchObject({ login: "subscription" });
      expect(engines.codexStart).toHaveBeenCalledOnce();
    }),
  );

  it.effect("checks the account the selection resolved to, not the name it was asked by", () =>
    Effect.gen(function* () {
      const accounts = accountsStub({ defaults: { codex: codexKeyAccount } });
      const { layer: serviceLayer, engines } = makeLayers({ accounts });

      const error = yield* Effect.flip(
        respond(
          newExchange({ credentials: { codex: "default" }, allowedLogin: "subscription" }),
        ).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toMatchObject({
        code: "login-not-allowed",
        message:
          'Connected codex account "default" holds an API key, and this request allows only a subscription. Nothing was sent to OpenAI.',
      });
      expect(engines.codexStart).not.toHaveBeenCalled();
    }),
  );

  it.effect("spends no launch on a refusal, and one on an exchange it runs", () =>
    Effect.gen(function* () {
      const take = vi.spyOn(ownerLaunchWindow, "take");
      const { layer: serviceLayer } = makeLayers({ accounts: accountsStub() });
      yield* Effect.flip(
        respond(
          newExchange({ credentials: { codex: "cacc_codex_key" }, allowedLogin: "subscription" }),
        ).pipe(Effect.provide(serviceLayer)),
      );
      const refused = take.mock.calls.length;
      yield* respond(newExchange({})).pipe(Effect.provide(serviceLayer));
      const ran = take.mock.calls.length - refused;
      take.mockRestore();

      expect(refused).toBe(0);
      expect(ran).toBe(1);
    }),
  );

  it.effect("refuses a Codex auth.json that Codex would spend a key from", () =>
    Effect.gen(function* () {
      const ambiguous = account({
        provider: "codex",
        id: "cacc_codex_ambiguous",
        encryptedPayload: `sealed:${JSON.stringify({
          authJson: JSON.stringify({
            OPENAI_API_KEY: "sk-proj-FAKEkeybesidearefreshtoken00000000",
            tokens: { access_token: "at-codex", refresh_token: "rt-codex", id_token: "idt-codex" },
          }),
        })}`,
      });
      const { layer: serviceLayer, engines } = makeLayers({
        accounts: accountsStub({ defaults: { codex: ambiguous } }),
      });

      const error = yield* Effect.flip(
        respond(
          newExchange({ credentials: { codex: "default" }, allowedLogin: "subscription" }),
        ).pipe(Effect.provide(serviceLayer)),
      );

      expect(error).toMatchObject({
        code: "login-not-allowed",
        receipt: { accountId: "cacc_codex_ambiguous", login: "api-key" },
      });
      expect(engines.codexStart).not.toHaveBeenCalled();
    }),
  );
});

describe("inference.module 401 feedback", () => {
  it.effect("logs a key it could not mark, and answers that it is not marked", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      accounts.markInvalid.mockImplementation(() => Effect.fail(new Error("database unavailable")));
      const logged: string[] = [];
      const { layer: serviceLayer } = makeLayers({ accounts });
      const refusing = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        serviceLayer,
        Layer.succeed(
          InferenceEngine,
          stubEngine({
            start: (start) =>
              Effect.promise(async () => start.onSessionEnd?.()).pipe(
                Effect.andThen(
                  Effect.fail(new InferenceEngineError({ reason: "auth-401", message: "401" })),
                ),
              ),
            continueSession: () =>
              Effect.fail(new InferenceEngineError({ reason: "session-not-found", message: "" })),
          }),
        ),
        Logger.layer([
          Logger.make((options) => {
            logged.push(`${JSON.stringify(options.message)} ${Cause.pretty(options.cause)}`);
          }),
        ]),
      );

      const error = yield* Effect.flip(
        respond(newExchange({ credentials: { claude: "cacc_claude_key" } })).pipe(
          Effect.provide(refusing),
        ),
      );

      expect(error).toMatchObject({ message: expect.stringContaining("It is not marked invalid") });
      expect(logged.join("\n")).toMatch(/cacc_claude_key[\s\S]*database unavailable/);
    }),
  );

  it.effect("never marks a key on words that only look like a 401", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();
      const { layer: serviceLayer } = makeLayers({
        accounts,
        codexStart: () =>
          Promise.reject(
            new InferenceEngineError({ reason: "auth-words", message: "401 Unauthorized" }),
          ),
      });
      const claudeLayer = Layer.mergeAll(
        testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
        serviceLayer,
        Layer.succeed(
          InferenceEngine,
          stubEngine({
            start: (start) =>
              Effect.promise(async () => start.onSessionEnd?.()).pipe(
                Effect.andThen(
                  Effect.fail(
                    new InferenceEngineError({ reason: "auth-words", message: "Invalid API key" }),
                  ),
                ),
              ),
            continueSession: () =>
              Effect.fail(
                new InferenceEngineError({ reason: "session-not-found", message: "none" }),
              ),
          }),
        ),
      );

      const codex = yield* Effect.flip(
        respond(newExchange({ credentials: { codex: "cacc_codex_key" } })).pipe(
          Effect.provide(serviceLayer),
        ),
      );
      const claude = yield* Effect.flip(
        respond(newExchange({ credentials: { claude: "cacc_claude_key" } })).pipe(
          Effect.provide(claudeLayer),
        ),
      );

      expect(accounts.markInvalid).not.toHaveBeenCalled();
      expect(codex).not.toHaveProperty("code");
      expect(claude).not.toHaveProperty("code");
      expect(claude).toMatchObject({
        message:
          "Your Claude API key ····wxyz was not accepted by Anthropic. It is not marked invalid; if the key was revoked, connect a new one. (Invalid API key)",
      });
      expect(codex).toMatchObject({ message: expect.stringContaining("(401 Unauthorized)") });
    }),
  );
});

describe("inference.module on a Claude key, against the real CLI", () => {
  let fake: FakeAnthropic;
  let engineLayer: Layer.Layer<InferenceEngine>;
  let engineScope: Scope.Closeable;
  const configDirs: string[] = [];

  beforeEach(async () => {
    fake = await startFakeAnthropic();
    engineScope = Effect.runSync(Scope.make());
    const realEngine = Effect.runSync(
      Layer.buildWithScope(claudeEngineFor({ anthropicBaseUrl: fake.baseUrl }), engineScope).pipe(
        Effect.map((context) => Context.get(context, InferenceEngine)),
      ),
    );
    engineLayer = Layer.succeed(InferenceEngine, {
      exchange: realEngine.exchange,
      start: (start) => {
        configDirs.push(start.auth.configDir);
        return realEngine.start(start);
      },
      continueSession: realEngine.continueSession,
    });
  });

  afterEach(async () => {
    await Effect.runPromise(Scope.close(engineScope, Exit.void));
    await expect
      .poll(() => configDirs.filter((dir) => existsSync(dir)), { timeout: 10_000 })
      .toEqual([]);
    await fake.close();
  });

  const withRealEngine = (accounts: ReturnType<typeof accountsStub>) =>
    Layer.mergeAll(makeLayers({ accounts }).layer, engineLayer);

  const keyExchange = newExchange({
    credentials: { claude: "cacc_claude_key" },
    tools: [{ name: "search", inputSchema: { type: "object" } }],
  });

  it.effect(
    "marks the key invalid on Anthropic's 401",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => claudeKeyAccount);
        fake.reply({ type: "status", status: 401, errorType: "authentication_error" });

        const error = yield* Effect.flip(
          respond(keyExchange).pipe(Effect.provide(withRealEngine(accounts))),
        );

        expect(new Set(fake.apiKeys)).toEqual(new Set([claudeKey]));
        expect(error).toMatchObject({
          code: "connected-account-refused",
          message:
            "Your Claude API key ····wxyz was refused by Anthropic. It is marked invalid; connect a new key.",
          receipt: { accountId: "cacc_claude_key", revision: 1, login: "api-key" },
        });
        expect(accounts.markInvalid).toHaveBeenCalledWith({ id: "cacc_claude_key", revision: 1 });
      }),
    60_000,
  );

  it.effect(
    "never sends the host's own Claude login when a setup token is refused",
    () =>
      Effect.gen(function* () {
        const hostToken = "sk-ant-oat01-FAKEtheapihostsownloginmustnotbeused000000host";
        const home = mkdtempSync(join(tmpdir(), "inference-host-home-"));
        mkdirSync(join(home, ".claude"), { mode: 0o700 });
        writeFileSync(
          join(home, ".claude", ".credentials.json"),
          JSON.stringify({
            claudeAiOauth: {
              accessToken: hostToken,
              refreshToken: "sk-ant-ort01-FAKEhostrefresh",
              expiresAt: Date.now() + 365 * 24 * 3_600_000,
              scopes: ["user:inference", "user:profile"],
              subscriptionType: "max",
            },
          }),
          { mode: 0o600 },
        );
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => setupTokenAccount);
        const previousHome = process.env["HOME"];
        process.env["HOME"] = home;
        fake.reply(
          ...Array.from({ length: 20 }, () => ({
            type: "status" as const,
            status: 401,
            errorType: "authentication_error",
          })),
        );

        yield* Effect.gen(function* () {
          yield* Effect.flip(
            respond(newExchange({ credentials: { claude: "cacc_claude_token" } })).pipe(
              Effect.provide(withRealEngine(accounts)),
            ),
          );
          yield* Effect.promise(() =>
            expect
              .poll(() => configDirs.filter((dir) => existsSync(dir)), { timeout: 10_000 })
              .toEqual([]),
          );
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              process.env["HOME"] = previousHome;
              rmSync(home, { recursive: true, force: true });
            }),
          ),
        );

        expect(fake.authorizations).toContain(`Bearer ${setupToken}`);
        const sent = [...fake.apiKeys, ...fake.authorizations].join("\n");
        expect(sent).not.toContain(hostToken);
      }),
    60_000,
  );

  it.effect(
    "marks nothing when a setup token's one 401 is followed by an answer",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => setupTokenAccount);
        fake.reply(
          { type: "status", status: 401, errorType: "authentication_error" },
          { type: "text", text: "answered after a retry" },
        );

        const response = yield* respond(
          newExchange({ credentials: { claude: "cacc_claude_token" } }),
        ).pipe(Effect.provide(withRealEngine(accounts)));

        expect(response.turn).toMatchObject({ type: "text", text: "answered after a retry" });
        expect(accounts.markInvalid).not.toHaveBeenCalled();
      }),
    60_000,
  );

  it.effect("refuses a key before any request when the request allows only a subscription", () =>
    Effect.gen(function* () {
      const accounts = accountsStub();

      const error = yield* Effect.flip(
        respond({ ...keyExchange, allowedLogin: "subscription" }).pipe(
          Effect.provide(withRealEngine(accounts)),
        ),
      );

      expect(error).toBeInstanceOf(InferenceConflictError);
      expect(error).toMatchObject({
        code: "login-not-allowed",
        receipt: { accountId: "cacc_claude_key", login: "api-key" },
      });
      expect(fake.apiKeys).toEqual([]);
      expect(accounts.updateSyncState).not.toHaveBeenCalled();
    }),
  );

  it.effect(
    "does not mark the key on a refusal whose words say 401 but whose status does not",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => claudeKeyAccount);
        fake.reply({
          type: "status",
          status: 400,
          errorType: "invalid_request_error",
          message: "401 Unauthorized: invalid x-api-key",
        });

        const error = yield* Effect.flip(
          respond(keyExchange).pipe(Effect.provide(withRealEngine(accounts))),
        );

        expect(error).toMatchObject({
          message: expect.stringContaining(
            "was not accepted by Anthropic. It is not marked invalid",
          ),
        });
        expect(error).toMatchObject({ message: expect.stringMatching(/\(Invalid API key\b.*\)$/) });
        expect(error).not.toHaveProperty("code");
        expect(accounts.markInvalid).not.toHaveBeenCalled();
      }),
    60_000,
  );

  it.effect(
    "marks the start's account on a 401 after a tool round",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => claudeKeyAccount);
        fake.reply(
          { type: "toolUse", name: "mcp__caller__search", input: {} },
          { type: "status", status: 401, errorType: "authentication_error" },
        );
        const serviceLayer = withRealEngine(accounts);

        const parked = yield* respond(keyExchange).pipe(Effect.provide(serviceLayer));
        if (parked.turn.type !== "toolCalls") throw new Error("expected a tool round");
        const toolCallId = parked.turn.calls[0]?.toolCallId ?? "";
        const error = yield* Effect.flip(
          respond({
            ownerUserId: "usr_1",
            sessionId: parked.sessionId,
            toolResults: [{ toolCallId, content: "found" }],
          }).pipe(Effect.provide(serviceLayer)),
        );

        expect(error).toMatchObject({ code: "connected-account-refused" });
        expect(accounts.markInvalid).toHaveBeenCalledWith({ id: "cacc_claude_key", revision: 1 });
      }),
    60_000,
  );

  it.effect(
    "keeps the exchange through a batch with a bad id, so a corrected one finishes it",
    () =>
      Effect.gen(function* () {
        const accounts = accountsStub();
        fake.reply(
          { type: "toolUse", name: "mcp__caller__search", input: {} },
          { type: "text", text: "found it" },
        );
        const serviceLayer = withRealEngine(accounts);

        const parked = yield* respond(keyExchange).pipe(Effect.provide(serviceLayer));
        if (parked.turn.type !== "toolCalls") throw new Error("expected a tool round");
        const toolCallId = parked.turn.calls[0]?.toolCallId ?? "";
        const results = (ids: readonly string[]) =>
          respond({
            ownerUserId: "usr_1",
            sessionId: parked.sessionId,
            toolResults: ids.map((id) => ({ toolCallId: id, content: "found" })),
          }).pipe(Effect.provide(serviceLayer));

        const refused = yield* Effect.flip(results([toolCallId, "tc_bogus"]));
        const finished = yield* results([toolCallId]);

        expect(refused).toBeInstanceOf(InferenceBadRequestError);
        expect(refused).toMatchObject({ receipt: { accountId: "cacc_claude_key" } });
        expect(finished.turn).toMatchObject({ type: "text", text: "found it" });
      }),
    60_000,
  );

  it.effect(
    "answers superseded to a late 401 from a key replaced since the exchange started",
    () =>
      Effect.gen(function* () {
        let current = claudeKeyAccount;
        const accounts = accountsStub();
        guardMarkInvalid(accounts, () => current);
        fake.reply(
          { type: "toolUse", name: "mcp__caller__search", input: {} },
          { type: "status", status: 401, errorType: "authentication_error" },
        );
        const serviceLayer = withRealEngine(accounts);

        const parked = yield* respond(keyExchange).pipe(Effect.provide(serviceLayer));
        if (parked.turn.type !== "toolCalls") throw new Error("expected a tool round");
        current = { ...claudeKeyAccount, credentialRevision: 2 };
        const error = yield* Effect.flip(
          respond({
            ownerUserId: "usr_1",
            sessionId: parked.sessionId,
            toolResults: [{ toolCallId: parked.turn.calls[0]?.toolCallId ?? "", content: "found" }],
          }).pipe(Effect.provide(serviceLayer)),
        );

        expect(error).toMatchObject({
          code: "connected-account-superseded",
          receipt: { accountId: "cacc_claude_key", revision: 1 },
        });
        expect(accounts.markInvalid).toHaveBeenCalledWith({ id: "cacc_claude_key", revision: 1 });
      }),
    60_000,
  );
});

describe("inference.module on a key with an endpoint, against the real CLIs", () => {
  const placeholder = "placeholder-key-for-the-gateway";
  const onEndpoint = (provider: "claude" | "codex", baseUrl: string) =>
    account({
      provider,
      id: `cacc_${provider}_gateway`,
      name: "gateway",
      kind: "api-key",
      encryptedPayload: `sealed:${JSON.stringify({ apiKey: placeholder, baseUrl })}`,
      metadata: { tokenSuffix: placeholder.slice(-4) },
    });
  const gatewayAccounts = (gateway: ConnectedAccount) =>
    accountsStub({ byName: { [`${gateway.provider}:gateway`]: gateway } });

  it.effect(
    "runs a Claude exchange on the endpoint, and names it when it refuses the key",
    () =>
      Effect.gen(function* () {
        const anthropic = yield* Effect.promise(() => startFakeAnthropic());
        const gateway = yield* Effect.promise(() => startFakeAnthropic({ path: "/anthropic" }));
        yield* Effect.gen(function* () {
          const accounts = gatewayAccounts(onEndpoint("claude", gateway.baseUrl));
          const serviceLayer = Layer.mergeAll(
            testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
            makeLayers({ accounts }).layer,
            claudeEngineFor({ anthropicBaseUrl: anthropic.baseUrl }),
          );
          gateway.reply({ type: "text", text: "answered by the gateway" });

          const answer = yield* respond(newExchange({ credentials: { claude: "gateway" } })).pipe(
            Effect.provide(serviceLayer),
          );
          expect(answer.turn).toMatchObject({ type: "text", text: "answered by the gateway" });

          gateway.reply({ type: "status", status: 401, errorType: "authentication_error" });
          const refused = yield* Effect.flip(
            respond(newExchange({ credentials: { claude: "gateway" } })).pipe(
              Effect.provide(serviceLayer),
            ),
          );
          expect(refused).toMatchObject({
            message: expect.stringContaining(
              `was refused by the endpoint at ${new URL(gateway.baseUrl).host}`,
            ),
          });

          expect(new Set(gateway.apiKeys)).toEqual(new Set([placeholder]));
          expect(anthropic.apiKeys).toEqual([]);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => gateway.close());
              yield* Effect.promise(() => anthropic.close());
            }),
          ),
        );
      }),
    90_000,
  );

  it.effect(
    "runs a Codex exchange on the endpoint with the key as its bearer token",
    () =>
      Effect.gen(function* () {
        const gateway = yield* Effect.promise(() =>
          startFakeOpenAi({ path: "/v1", text: "answered by the gateway" }),
        );
        yield* Effect.gen(function* () {
          const accounts = gatewayAccounts(onEndpoint("codex", gateway.baseUrl));
          const serviceLayer = Layer.mergeAll(
            testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
            makeLayers({ accounts }).layer,
            codexEngineFor({ timeoutMs: 60_000 }),
          );

          const answer = yield* respond(newExchange({ credentials: { codex: "gateway" } })).pipe(
            Effect.provide(serviceLayer),
          );

          expect(answer).toMatchObject({
            turn: { type: "text", text: "answered by the gateway" },
            receipt: { accountId: "cacc_codex_gateway", login: "api-key" },
          });
          expect(gateway.requests).toContain("POST /v1/responses");
          expect(new Set(gateway.authorizations)).toEqual(new Set([`Bearer ${placeholder}`]));
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => gateway.close());
            }),
          ),
        );
      }),
    90_000,
  );

  const privatePath = "/private-company/tenant-5678";
  const leaksOf = (baseUrl: string) => [baseUrl, privatePath, "private-company", "tenant-5678"];

  it.effect(
    "a Claude endpoint's refusal never shows the endpoint's URL or its path",
    () =>
      Effect.gen(function* () {
        const anthropic = yield* Effect.promise(() => startFakeAnthropic());
        const gateway = yield* Effect.promise(() => startFakeAnthropic({ path: privatePath }));
        yield* Effect.gen(function* () {
          const serviceLayer = Layer.mergeAll(
            testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
            makeLayers({ accounts: gatewayAccounts(onEndpoint("claude", gateway.baseUrl)) }).layer,
            claudeEngineFor({ anthropicBaseUrl: anthropic.baseUrl }),
          );
          gateway.reply({
            type: "status",
            status: 403,
            errorType: "permission_error",
            message: `forbidden: ${gateway.baseUrl}/v1/messages is closed to this key`,
          });

          const refused = yield* Effect.flip(
            respond(newExchange({ credentials: { claude: "gateway" } })).pipe(
              Effect.provide(serviceLayer),
            ),
          );

          expect(refused).toMatchObject({ message: expect.stringContaining("forbidden") });
          const body = JSON.stringify(refused);
          for (const leaked of leaksOf(gateway.baseUrl)) expect(body).not.toContain(leaked);
          expect(new Set(gateway.apiKeys)).toEqual(new Set([placeholder]));
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => gateway.close());
              yield* Effect.promise(() => anthropic.close());
            }),
          ),
        );
      }),
    90_000,
  );

  it.effect(
    "a Codex endpoint's refusal never shows the endpoint's URL or its path",
    () =>
      Effect.gen(function* () {
        const gateway = yield* Effect.promise(() =>
          startFakeOpenAi({ path: `${privatePath}/v1`, refuseWith: 403 }),
        );
        yield* Effect.gen(function* () {
          const serviceLayer = Layer.mergeAll(
            testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY }),
            makeLayers({ accounts: gatewayAccounts(onEndpoint("codex", gateway.baseUrl)) }).layer,
            codexEngineFor({ timeoutMs: 60_000 }),
          );

          const refused = yield* Effect.flip(
            respond(newExchange({ credentials: { codex: "gateway" } })).pipe(
              Effect.provide(serviceLayer),
            ),
          );

          expect(refused).toMatchObject({ message: expect.stringContaining("403") });
          const body = JSON.stringify(refused);
          for (const leaked of leaksOf(gateway.baseUrl)) expect(body).not.toContain(leaked);
          expect(gateway.requests).toContain(`POST ${privatePath}/v1/responses`);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* Effect.promise(() => gateway.close());
            }),
          ),
        );
      }),
    90_000,
  );
});
