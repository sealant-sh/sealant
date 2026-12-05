import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Exit, Scope } from "effect";
import { TestClock } from "effect/testing";

import type { MicrovmAuthTokenInput } from "./api.js";
import {
  makeMicrovmEndpointTokens,
  microvmEndpointTokensFromEnv,
  MicrovmTokenMintError,
} from "./endpoint-tokens.js";

const fakeMinter = () => {
  const mints: MicrovmAuthTokenInput[] = [];
  let failNext = false;
  return {
    mints,
    failNextMint: () => {
      failNext = true;
    },
    api: {
      createAuthToken: (input: MicrovmAuthTokenInput) => {
        mints.push(input);
        if (failNext) {
          failNext = false;
          return Promise.reject(new Error("throttled"));
        }
        return Promise.resolve(`token-${mints.length}`);
      },
    },
  };
};

const build = (
  minter: ReturnType<typeof fakeMinter>,
  webSocketAuth: "header" | "subprotocol" = "header",
) =>
  makeMicrovmEndpointTokens({
    api: minter.api,
    port: 8080,
    ttlMinutes: 60,
    refreshMarginMs: 5 * 60_000,
    webSocketAuth,
  });

const START = Date.parse("2026-09-13T10:00:00.000Z");
const minutes = (count: number) => Duration.minutes(count);

/** Lets a mint the test clock woke answer: its promise settles on the event loop. */
const settle = Effect.promise(() => new Promise((resolve) => setImmediate(resolve))).pipe(
  Effect.repeat({ times: 3 }),
);

/** Moves the test clock, then lets what it woke finish. */
const advance = (duration: Parameters<typeof TestClock.adjust>[0]) =>
  TestClock.adjust(duration).pipe(Effect.andThen(settle));

describe("MicrovmEndpointTokens", () => {
  it.effect(
    "mints once per VM with the configured TTL and port, then serves the cached token",
    () =>
      Effect.gen(function* () {
        yield* TestClock.setTime(START);
        const minter = fakeMinter();
        const tokens = yield* build(minter);
        expect(yield* tokens.token("microvm-1")).toBe("token-1");
        expect(yield* tokens.token("microvm-1")).toBe("token-1");
        expect(yield* tokens.token("microvm-2")).toBe("token-2");
        expect(minter.mints).toEqual([
          { microvmId: "microvm-1", expirationInMinutes: 60, port: 8080 },
          { microvmId: "microvm-2", expirationInMinutes: 60, port: 8080 },
        ]);
        expect(yield* tokens.expiresAt("microvm-1")).toBe(Date.parse("2026-09-13T11:00:00.000Z"));
      }),
  );

  it.effect("re-mints once a token is within the refresh margin of expiry", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(START);
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      yield* tokens.token("microvm-1");
      yield* TestClock.setTime(Date.parse("2026-09-13T10:54:00.000Z"));
      expect(yield* tokens.token("microvm-1")).toBe("token-1");
      yield* TestClock.setTime(Date.parse("2026-09-13T10:55:30.000Z"));
      expect(yield* tokens.token("microvm-1")).toBe("token-2");
      expect(minter.mints).toHaveLength(2);
    }),
  );

  it.effect("shares one in-flight mint between concurrent callers", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      const [a, b, c] = yield* Effect.all(
        [tokens.token("microvm-1"), tokens.token("microvm-1"), tokens.headers("microvm-1")],
        { concurrency: "unbounded" },
      );
      expect(a).toBe("token-1");
      expect(b).toBe("token-1");
      expect(c).toEqual({ "X-aws-proxy-auth": "token-1", "X-aws-proxy-port": "8080" });
      expect(minter.mints).toHaveLength(1);
    }),
  );

  it.effect("does not keep a failed mint: the next caller mints again", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      minter.failNextMint();
      const failed = yield* Effect.flip(tokens.token("microvm-1"));
      expect(failed).toBeInstanceOf(MicrovmTokenMintError);
      expect(yield* tokens.token("microvm-1")).toBe("token-2");
    }),
  );

  it.effect(
    "carries the token as proxy headers by default, or as the documented subprotocols",
    () =>
      Effect.gen(function* () {
        const minter = fakeMinter();
        expect(yield* (yield* build(minter)).connectMaterial("microvm-1")).toEqual({
          headers: { "X-aws-proxy-auth": "token-1", "X-aws-proxy-port": "8080" },
        });
        expect(yield* (yield* build(minter, "subprotocol")).connectMaterial("microvm-1")).toEqual({
          protocols: [
            "lambda-microvms",
            "lambda-microvms.authentication.token-2",
            "lambda-microvms.port.8080",
          ],
        });
      }),
  );

  it.effect("keeps a held VM's token fresh on the clock and stops when the last hold ends", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      const a = yield* Scope.make();
      yield* tokens.hold("microvm-1").pipe(Scope.provide(a));
      // The first hold mints at once (nothing cached yet).
      yield* advance(0);
      expect(minter.mints).toHaveLength(1);
      const b = yield* Scope.make();
      yield* tokens.hold("microvm-1").pipe(Scope.provide(b));
      // 55 minutes later (the margin before expiry) the token is minted again, unprompted, and
      // the two holds share the mint.
      yield* advance(55 * 60_000 - 1);
      expect(minter.mints).toHaveLength(1);
      yield* advance(1);
      expect(minter.mints).toHaveLength(2);
      expect(yield* tokens.token("microvm-1")).toBe("token-2");
      // Still held by B after A ends: the next refresh happens.
      yield* Scope.close(a, Exit.void);
      yield* advance(minutes(55));
      expect(minter.mints).toHaveLength(3);
      // No hold left: no further mints.
      yield* Scope.close(b, Exit.void);
      yield* advance(minutes(600));
      expect(minter.mints).toHaveLength(3);
    }),
  );

  it.effect("tries a failed refresh again after the margin instead of dropping the hold", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      yield* tokens.token("microvm-1");
      yield* tokens.hold("microvm-1");
      yield* settle;
      minter.failNextMint();
      yield* advance(minutes(55));
      expect(minter.mints).toHaveLength(2); // failed
      yield* advance(minutes(5));
      expect(minter.mints).toHaveLength(3); // tried again at the margin
      expect(yield* tokens.token("microvm-1")).toBe("token-3");
    }),
  );

  it.effect("forget drops the cache and ends the holds for a VM that is gone", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* build(minter);
      yield* tokens.token("microvm-1");
      yield* tokens.hold("microvm-1");
      yield* settle;
      yield* tokens.forget("microvm-1");
      expect(yield* tokens.expiresAt("microvm-1")).toBeUndefined();
      yield* advance(minutes(120));
      expect(minter.mints).toHaveLength(1);
      expect(yield* tokens.token("microvm-1")).toBe("token-2");
    }),
  );

  it.effect("holds a margin that is not shorter than the TTL to half the TTL", () =>
    Effect.gen(function* () {
      const minter = fakeMinter();
      const tokens = yield* makeMicrovmEndpointTokens({
        api: minter.api,
        port: 8080,
        ttlMinutes: 10,
        refreshMarginMs: 10 * 60_000,
        webSocketAuth: "header",
      });
      yield* tokens.token("microvm-1");
      yield* advance(minutes(4));
      expect(yield* tokens.token("microvm-1")).toBe("token-1");
      yield* advance(minutes(1));
      expect(yield* tokens.token("microvm-1")).toBe("token-2");
    }),
  );
});

describe("microvmEndpointTokensFromEnv", () => {
  it.effect("is undefined without a region, and otherwise applies the documented defaults", () =>
    Effect.gen(function* () {
      expect(yield* microvmEndpointTokensFromEnv({})).toBeUndefined();
      const minter = fakeMinter();
      const tokens = yield* microvmEndpointTokensFromEnv(
        { SEALANT_MICROVM_REGION: "eu-central-1" },
        minter.api,
      );
      if (tokens === undefined) throw new Error("expected a token source");
      expect(yield* tokens.connectMaterial("microvm-1")).toEqual({
        headers: { "X-aws-proxy-auth": "token-1", "X-aws-proxy-port": "8080" },
      });
      expect(minter.mints).toEqual([
        { microvmId: "microvm-1", expirationInMinutes: 60, port: 8080 },
      ]);
      const custom = yield* microvmEndpointTokensFromEnv(
        {
          SEALANT_MICROVM_REGION: "eu-central-1",
          SEALANT_MICROVM_AGENT_PORT: 9000,
          SEALANT_MICROVM_TOKEN_TTL_MINUTES: 30,
          SEALANT_MICROVM_WS_AUTH: "subprotocol",
        },
        minter.api,
      );
      if (custom === undefined) throw new Error("expected a token source");
      expect(yield* custom.connectMaterial("microvm-2")).toEqual({
        protocols: [
          "lambda-microvms",
          "lambda-microvms.authentication.token-2",
          "lambda-microvms.port.9000",
        ],
      });
      expect(minter.mints[1]).toEqual({
        microvmId: "microvm-2",
        expirationInMinutes: 30,
        port: 9000,
      });
    }),
  );
});
