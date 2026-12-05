import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { afterEach, describe, expect, it, vi } from "@effect/vitest";
import {
  BudgetExceededError,
  GitHubServiceUnavailableError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
} from "@sealant/api-contracts";
import { Cause, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";

import * as SealantApiClientLayer from "./effect/api-client/layer.js";
import {
  createWorkspaceOp,
  CurrentRetryPolicy,
  DEFAULT_HTTP_RETRY_POLICY,
  getRunOp,
  getWorkspaceOp,
  resolveInternalConfig,
  retryTransientEffect,
} from "./effect/index.js";
import { opencode, Sealant, SealantApiError, SealantBudgetExceededError } from "./index.js";

const now = "2026-11-28T00:00:00.000Z";
const workspaceWire = {
  workspaceId: "ws_1",
  name: "test",
  ownerUserId: "alice",
  status: "ready",
  createdAt: now,
  updatedAt: now,
};
const runWire = {
  runId: "run_1",
  workspaceId: "ws_1",
  ownerUserId: "alice",
  harnessId: "codex",
  mode: "one-shot",
  status: "completed",
  createdAt: now,
  updatedAt: now,
};

const json = (
  response: ServerResponse,
  body: unknown,
  status = 200,
  headers: Record<string, string> = {},
) => {
  response.writeHead(status, { "content-type": "application/json", ...headers });
  response.end(JSON.stringify(body));
};

const startServer = async (
  handler: (req: IncomingMessage, res: ServerResponse, attempt: number) => void,
) => {
  let hits = 0;
  const server = createServer((req, res) => {
    hits += 1;
    handler(req, res, hits);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("Expected TCP listener");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    get hits() {
      return hits;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        });
      });
    },
  };
};

/** `startServer` for an Effect test: the server closes when the test's scope does. */
const serving = (handler: Parameters<typeof startServer>[0]) =>
  Effect.acquireRelease(
    Effect.promise(() => startServer(handler)),
    (server) => Effect.promise(() => server.close()),
  );

describe("SDK HTTP retry & timeout middleware", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("retries transient socket resets and 5xx responses on any GET automatically", async () => {
    const server = await startServer((req, res, attempt) => {
      if (attempt === 1) {
        // Hard socket reset -> HttpClientError.TransportError
        req.socket.destroy();
        return;
      }
      if (attempt === 2) {
        json(res, { message: "bad gateway" }, 502);
        return;
      }
      if (attempt === 3) {
        json(res, { _tag: "WorkspaceInternalServerError", message: "db hiccup" }, 500);
        return;
      }
      json(res, workspaceWire, 200);
    });

    const client = new Sealant({ baseUrl: server.baseUrl, ownerUserId: "alice" });
    try {
      const workspace = await client.workspaces.get("ws_1");
      expect(workspace.id).toBe("ws_1");
      expect(server.hits).toBe(4);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it.live(
    "retries transient 5xx on other GET endpoints like getRunOp without per-call wrappers",
    () =>
      Effect.gen(function* () {
        const server = yield* serving((_req, res, attempt) => {
          if (attempt === 1) {
            json(res, { _tag: "RunInternalServerError", message: "transient" }, 500);
            return;
          }
          json(res, runWire, 200);
        });

        const layer = SealantApiClientLayer.layerFromInternalConfig(
          resolveInternalConfig({ baseUrl: server.baseUrl }),
        );
        const run = yield* getRunOp("run_1", "alice").pipe(
          Effect.provideService(CurrentRetryPolicy, {
            ...DEFAULT_HTTP_RETRY_POLICY,
            initialBackoffMs: 10,
          }),
          Effect.provide(layer),
        );
        expect(run.runId).toBe("run_1");
        expect(server.hits).toBe(2);
      }),
  );

  it.live("returns the final decoded contract error after exhausting GET retries", () =>
    Effect.gen(function* () {
      const server = yield* serving((_req, res) => {
        json(res, { _tag: "WorkspaceInternalServerError", message: "still broken" }, 500);
      });

      const layer = SealantApiClientLayer.layerFromInternalConfig(
        resolveInternalConfig({ baseUrl: server.baseUrl }),
      );
      const exit = yield* Effect.exit(
        getWorkspaceOp("ws_1", "alice").pipe(
          Effect.provideService(CurrentRetryPolicy, {
            ...DEFAULT_HTTP_RETRY_POLICY,
            maxRetries: 2,
            initialBackoffMs: 10,
          }),
          Effect.provide(layer),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const squashed = Cause.squash(exit.cause);
        expect(squashed).toBeInstanceOf(WorkspaceInternalServerError);
      }
      expect(server.hits).toBe(3);
    }),
  );

  it.live("times out a hung GET at requestTimeoutMs and retries it", () =>
    Effect.gen(function* () {
      const server = yield* serving((_req, res, attempt) => {
        if (attempt === 1) {
          // Never reply — forces the middleware's per-attempt read timeout.
          return;
        }
        json(res, workspaceWire, 200);
      });

      const layer = SealantApiClientLayer.layerFromInternalConfig(
        resolveInternalConfig({ baseUrl: server.baseUrl }),
      );
      const details = yield* getWorkspaceOp("ws_1", "alice").pipe(
        Effect.provideService(CurrentRetryPolicy, {
          ...DEFAULT_HTTP_RETRY_POLICY,
          requestTimeoutMs: 60,
          initialBackoffMs: 10,
          maxRetries: 2,
        }),
        Effect.provide(layer),
      );
      expect(details.workspaceId).toBe("ws_1");
      expect(server.hits).toBe(2);
    }),
  );

  it("does not retry 404 or default 429 budget refusals on GET", async () => {
    const notFound = await startServer((_req, res) => {
      json(res, { _tag: "WorkspaceNotFoundError", message: "missing" }, 404);
    });
    const budget = await startServer((_req, res) => {
      json(
        res,
        {
          _tag: "BudgetExceededError",
          message: "slow down",
          budget: "owner",
          limit: 10,
          retryAfterSeconds: 30,
        },
        429,
        { "retry-after": "30" },
      );
    });

    const c1 = new Sealant({ baseUrl: notFound.baseUrl, ownerUserId: "alice" });
    const c2 = new Sealant({ baseUrl: budget.baseUrl, ownerUserId: "alice" });
    try {
      await expect(c1.workspaces.get("ws_missing")).rejects.toBeInstanceOf(SealantApiError);
      expect(notFound.hits).toBe(1);

      await expect(c2.workspaces.get("ws_1")).rejects.toBeInstanceOf(SealantBudgetExceededError);
      expect(budget.hits).toBe(1);
    } finally {
      await c1.close();
      await c2.close();
      await notFound.close();
      await budget.close();
    }
  });

  it.live(
    "retries TransportError on POST with idempotency-key, never unkeyed POST or 503 refusals",
    () =>
      Effect.gen(function* () {
        const transportDrop = yield* serving((req, res, attempt) => {
          if (attempt === 1) {
            req.socket.destroy();
            return;
          }
          json(
            res,
            {
              workspaceId: "ws_1",
              name: "test",
              status: "queued",
              registryId: "default",
              repository: "fixture",
              tag: "latest",
            },
            202,
          );
        });

        const layer = SealantApiClientLayer.layerFromInternalConfig(
          resolveInternalConfig({ baseUrl: transportDrop.baseUrl }),
        );
        const payload = {
          name: "test",
          ownerUserId: "alice",
          registryId: "default",
          repository: "fixture",
          tag: "latest",
          spec: { harness: { id: "opencode" } },
        };

        // With idempotency-key: retries the dropped connection and succeeds.
        const created = yield* createWorkspaceOp(payload, "idem-key-1").pipe(
          Effect.provideService(CurrentRetryPolicy, {
            ...DEFAULT_HTTP_RETRY_POLICY,
            initialBackoffMs: 10,
          }),
          Effect.provide(layer),
        );
        expect(created.workspaceId).toBe("ws_1");
        expect(transportDrop.hits).toBe(2);

        // Without idempotency-key: never retries even on TransportError.
        const unkeyedDrop = yield* serving((req) => {
          req.socket.destroy();
        });
        const cUnkeyed = yield* Effect.acquireRelease(
          Effect.sync(() => new Sealant({ baseUrl: unkeyedDrop.baseUrl, ownerUserId: "alice" })),
          (client) => Effect.promise(() => client.close()),
        );
        // The Promise facade: its rejection is what a caller sees.
        yield* Effect.promise(() =>
          expect(
            cUnkeyed.workspaces.create({
              repository: "github.com/acme/app",
              harness: opencode(),
              wait: false,
            }),
          ).rejects.toThrow(),
        );
        expect(unkeyedDrop.hits).toBe(1);

        // With idempotency-key + 503 capability refusal: never retries HTTP responses on POST.
        const refused = yield* serving((_req, res) => {
          json(
            res,
            {
              _tag: "WorkspaceServiceUnavailableError",
              message: "No boat adapter",
              code: "unsupported-runtime",
            },
            503,
          );
        });
        const refusedLayer = SealantApiClientLayer.layerFromInternalConfig(
          resolveInternalConfig({ baseUrl: refused.baseUrl }),
        );
        const exit = yield* Effect.exit(
          createWorkspaceOp(payload, "idem-key-2").pipe(
            Effect.provideService(CurrentRetryPolicy, {
              ...DEFAULT_HTTP_RETRY_POLICY,
              initialBackoffMs: 10,
            }),
            Effect.provide(refusedLayer),
          ),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(refused.hits).toBe(1);
      }),
  );
});

describe("retryTransientEffect()", () => {
  it.effect("retries contract-tagged transient errors and stops on permanent ones", () =>
    Effect.gen(function* () {
      let attempts = 0;
      const retrying = yield* Effect.suspend(
        (): Effect.Effect<string, WorkspaceInternalServerError | GitHubServiceUnavailableError> => {
          attempts += 1;
          if (attempts === 1) {
            return Effect.fail(new WorkspaceInternalServerError({ message: "blip 1" }));
          }
          if (attempts === 2) {
            return Effect.fail(new GitHubServiceUnavailableError({ message: "blip 2" }));
          }
          return Effect.succeed("ok");
        },
      ).pipe(retryTransientEffect({ initialBackoffMs: 5, maxRetries: 3 }), Effect.forkChild);
      // Past every backoff the policy can take, on the test clock.
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(retrying)).toBe("ok");
      expect(attempts).toBe(3);

      for (const permanent of [
        new WorkspaceNotFoundError({ message: "missing" }),
        new WorkspaceServiceUnavailableError({ message: "no boat", code: "unsupported-runtime" }),
        new BudgetExceededError({
          message: "rate limited",
          budget: "owner",
          limit: 5,
          retryAfterSeconds: 1,
        }),
      ]) {
        let calls = 0;
        const exit = yield* Effect.exit(
          Effect.suspend(() => {
            calls += 1;
            return Effect.fail(permanent);
          }).pipe(retryTransientEffect({ initialBackoffMs: 5, maxRetries: 3 })),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(calls).toBe(1);
      }
    }),
  );

  it.effect("retries BudgetExceededError when retryBudgetExceeded is enabled", () =>
    Effect.gen(function* () {
      let calls = 0;
      const retrying = yield* Effect.suspend(() => {
        calls += 1;
        if (calls === 1) {
          return Effect.fail(
            new BudgetExceededError({
              message: "rate limited",
              budget: "owner",
              limit: 5,
              retryAfterSeconds: 0,
            }),
          );
        }
        return Effect.succeed("recovered");
      }).pipe(
        retryTransientEffect({
          initialBackoffMs: 5,
          maxRetries: 2,
          retryBudgetExceeded: true,
        }),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(retrying)).toBe("recovered");
      expect(calls).toBe(2);
    }),
  );
});
