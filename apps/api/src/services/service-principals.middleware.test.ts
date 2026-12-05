import { describe, expect, it } from "@effect/vitest";
import { BudgetExceededError } from "@sealant/api-contracts";
import { Effect, Schema } from "effect";
import { HttpServerRequest, HttpServerResponse } from "effect/http";

import { makeRateWindow } from "./budgets.js";
import {
  CurrentPrincipal,
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "./service-principals.js";

const ok = Effect.succeed(HttpServerResponse.text("ok"));

const statusOf = (
  keys: string | undefined,
  url: string,
  init: { readonly method?: string; readonly headers?: Record<string, string> } = {},
) =>
  servicePrincipalMiddleware(
    makeServicePrincipals(keys),
    "gateway-secret",
  )(ok).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://localhost${url}`, init)),
    ),
    Effect.map((response) => response.status),
  );

/** The principal kind a handler behind the gate observes. */
const principalOf = (
  url: string,
  init: { readonly method?: string; readonly headers?: Record<string, string> },
) =>
  servicePrincipalMiddleware(
    makeServicePrincipals("k"),
    "gateway-secret",
  )(
    Effect.gen(function* () {
      return HttpServerResponse.text((yield* CurrentPrincipal).kind);
    }),
  ).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(new Request(`http://localhost${url}`, init)),
    ),
    Effect.flatMap((response) => Effect.promise(() => HttpServerResponse.toWeb(response).text())),
  );

describe("service principal middleware", () => {
  it.effect(
    "passes everything through only when built without keys (the development exception)",
    () =>
      Effect.gen(function* () {
        // index.ts refuses to start in this state unless resolveAuthPosture answered `open`.
        expect(yield* statusOf(undefined, "/v1/workspaces?ownerUserId=u")).toBe(200);
      }),
  );

  it.effect("keeps liveness, docs and preflight public", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k", "/healthz")).toBe(200);
      expect(yield* statusOf("k", "/readyz")).toBe(200);
      expect(yield* statusOf("k", "/openapi.json")).toBe(200);
      expect(yield* statusOf("k", "/docs/")).toBe(200);
      expect(yield* statusOf("k", "/v1/workspaces", { method: "OPTIONS" })).toBe(200);
    }),
  );

  it.effect("rejects /v1 without a credential and with a wrong key", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k", "/v1/workspaces?ownerUserId=u")).toBe(401);
      expect(
        yield* statusOf("k", "/v1/workspaces", { headers: { authorization: "Bearer nope" } }),
      ).toBe(401);
      expect(yield* statusOf("k", "/v1/users", { method: "POST" })).toBe(401);
    }),
  );

  it.effect(
    "admits only a service key to the resource domain routes: a user's bearer or the gateway's secret is a 401",
    () =>
      Effect.gen(function* () {
        const path = "/v1/resource-domains";
        expect(
          yield* statusOf("k", path, { method: "POST", headers: { authorization: "Bearer k" } }),
        ).toBe(200);
        expect(
          yield* statusOf("k", path, {
            method: "POST",
            headers: { authorization: "Bearer usr-token" },
          }),
        ).toBe(401);
        expect(
          yield* statusOf("k", `${path}/rdm:1`, {
            headers: { "x-sealant-gateway-token": "gateway-secret" },
          }),
        ).toBe(401);
      }),
  );

  it.effect(
    "admits only a service key to every exec route: a user's access token or the gateway's secret is a 401",
    () =>
      Effect.gen(function* () {
        for (const route of ["exec", "exec-as-user", "exec-sync", "exec-sync-as-user"]) {
          const path = `/v1/workspaces/w/${route}`;
          expect(
            yield* statusOf("k", path, { method: "POST", headers: { authorization: "Bearer k" } }),
          ).toBe(200);
          expect(
            yield* statusOf("k", path, {
              method: "POST",
              headers: { authorization: "Bearer slt_user" },
            }),
          ).toBe(401);
          expect(yield* statusOf("k", `${path}?token=k`, { method: "POST" })).toBe(401);
          expect(
            yield* statusOf("k", path, {
              method: "POST",
              headers: { "x-sealant-gateway-token": "gateway-secret" },
            }),
          ).toBe(401);
        }
      }),
  );

  it.effect("admits a service key by header or by query token", () =>
    Effect.gen(function* () {
      expect(
        yield* statusOf("k1,k2", "/v1/users", { headers: { authorization: "Bearer k2" } }),
      ).toBe(200);
      expect(yield* statusOf("k1", "/v1/sessions/s/attach?token=k1")).toBe(200);
    }),
  );

  it.effect(
    "admits a service key from the Authorization header on the gated WebSocket upgrade paths",
    () =>
      Effect.gen(function* () {
        // The SDK sends its key in the upgrade's header and never in the URL. `/forward/v2` admits
        // after the upgrade, in its own route (`workspaces.forward-v2.test.ts`).
        const bearer = { headers: { authorization: "Bearer k" } };
        for (const path of [
          "/v1/sessions/s/attach?ownerUserId=u",
          "/v1/workspaces/w/forward?port=3000&ownerUserId=u",
        ]) {
          expect(yield* principalOf(path, bearer)).toBe("service");
        }
      }),
  );

  it.effect("reads a query token on the session surface only", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k1", "/v1/workspaces?ownerUserId=u&token=k1")).toBe(401);
      expect(yield* statusOf("k1", "/v1/runs/run_1?token=k1")).toBe(401);
      expect(yield* statusOf("k1", "/v1/workspaces/w/forward?token=k1")).toBe(200);
    }),
  );

  it.effect("admits GitHub's signed webhook delivery, and nothing beside it", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k", "/v1/github/webhooks", { method: "POST" })).toBe(200);
      expect(yield* statusOf("k", "/v1/github/webhooks")).toBe(401);
      expect(yield* statusOf("k", "/v1/github/webhooks/x", { method: "POST" })).toBe(401);
      expect(yield* statusOf("k", "/v1/github/installations", { method: "POST" })).toBe(401);
    }),
  );

  it.effect("lets the session surface through with any bearer for the handler to validate", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k", "/v1/sessions/s/output/stream?token=slt_user")).toBe(200);
      expect(
        yield* statusOf("k", "/v1/sessions", { headers: { authorization: "Bearer slt_user" } }),
      ).toBe(200);
      expect(yield* statusOf("k", "/v1/workspaces/w/forward?token=slt_user")).toBe(200);
      // …but still nothing without one.
      expect(yield* statusOf("k", "/v1/sessions/s/output/stream?ownerUserId=u")).toBe(401);
    }),
  );

  const gateway = { "x-sealant-gateway-token": "gateway-secret" };

  it.effect("admits the gateway's secret to its own routes, and verifies it", () =>
    Effect.gen(function* () {
      expect(
        yield* statusOf("k", "/v1/ssh-keys/resolve-principal", {
          method: "POST",
          headers: gateway,
        }),
      ).toBe(200);
      expect(yield* statusOf("k", "/v1/workspaces/w/ssh-target", { headers: gateway })).toBe(200);
      // The run recorder: create and update, nothing else.
      expect(yield* statusOf("k", "/v1/runs", { method: "POST", headers: gateway })).toBe(200);
      expect(yield* statusOf("k", "/v1/runs/run_1", { method: "PATCH", headers: gateway })).toBe(
        200,
      );

      expect(yield* statusOf("k", "/v1/ssh-keys/resolve-principal", { method: "POST" })).toBe(401);
      // Presence of the header used to be enough to pass the gate.
      expect(
        yield* statusOf("k", "/v1/ssh-keys/resolve-principal", {
          method: "POST",
          headers: { "x-sealant-gateway-token": "wrong" },
        }),
      ).toBe(401);
    }),
  );

  it.effect("holds the gateway's secret to those routes: it is not a service key", () =>
    Effect.gen(function* () {
      expect(yield* statusOf("k", "/v1/runs", { headers: gateway })).toBe(401);
      expect(yield* statusOf("k", "/v1/runs/run_1", { headers: gateway })).toBe(401);
      expect(yield* statusOf("k", "/v1/runs/run_1/timeline", { headers: gateway })).toBe(401);
      expect(yield* statusOf("k", "/v1/workspaces", { method: "POST", headers: gateway })).toBe(
        401,
      );
      expect(yield* statusOf("k", "/v1/workspaces/w", { headers: gateway })).toBe(401);
      expect(
        yield* statusOf("k", "/v1/connected-accounts?ownerUserId=u", { headers: gateway }),
      ).toBe(401);
    }),
  );

  it.effect("tells handlers which credential was admitted", () =>
    Effect.gen(function* () {
      expect(yield* principalOf("/v1/runs", { headers: { authorization: "Bearer k" } })).toBe(
        "service",
      );
      expect(yield* principalOf("/v1/runs", { method: "POST", headers: gateway })).toBe("gateway");
      expect(yield* principalOf("/v1/sessions/s?token=slt_user", {})).toBe("bearer");
      // A service key on a gateway route is a service principal, not a gateway.
      expect(
        yield* principalOf("/v1/runs", {
          method: "POST",
          headers: { ...gateway, authorization: "Bearer k" },
        }),
      ).toBe("service");
    }),
  );

  it.effect("refuses a credential over its request budget with the contract's 429 shape", () =>
    Effect.gen(function* () {
      const gate = servicePrincipalMiddleware(makeServicePrincipals("k"), "gateway-secret", {
        window: makeRateWindow(),
        requestsPerMinute: 2,
        now: () => 1_000,
      });
      const send = () =>
        gate(ok).pipe(
          Effect.provideService(
            HttpServerRequest.HttpServerRequest,
            HttpServerRequest.fromWeb(
              new Request("http://localhost/v1/runs?ownerUserId=u", {
                headers: { authorization: "Bearer k" },
              }),
            ),
          ),
          Effect.map((response) => HttpServerResponse.toWeb(response)),
        );
      expect((yield* send()).status).toBe(200);
      expect((yield* send()).status).toBe(200);
      const refused = yield* send();
      expect(refused.status).toBe(429);
      expect(refused.headers.get("retry-after")).toBe("60");
      const body: unknown = yield* Effect.promise(() => refused.json());
      expect(Schema.decodeUnknownSync(BudgetExceededError)(body)).toMatchObject({
        budget: "principalRequestsPerMinute",
        limit: 2,
        retryAfterSeconds: 60,
      });
    }),
  );

  it.effect(
    "keeps non-service principal allowances unchanged when service keys reserve interactive capacity",
    () =>
      Effect.gen(function* () {
        for (const [keys, url, headers] of [
          ["k", "/v1/sessions/s", { authorization: "Bearer user-token" }],
          ["k", "/v1/workspaces/w/ssh-target", { "x-sealant-gateway-token": "gateway-secret" }],
          [undefined, "/v1/workspaces", {}],
        ] as const) {
          const gate = servicePrincipalMiddleware(makeServicePrincipals(keys), "gateway-secret", {
            window: makeRateWindow(),
            requestsPerMinute: 2,
            interactiveReservePercent: 50,
            now: () => 1000,
          });
          const send = () =>
            gate(ok).pipe(
              Effect.provideService(
                HttpServerRequest.HttpServerRequest,
                HttpServerRequest.fromWeb(new Request(`http://localhost${url}`, { headers })),
              ),
              Effect.map((r) => r.status),
            );
          expect(yield* send()).toBe(200);
          expect(yield* send()).toBe(200);
          expect(yield* send()).toBe(429);
        }
      }),
  );

  it.effect(
    "budgets the gateway's key lookups apart, so spending them leaves connected people's checks",
    () =>
      Effect.gen(function* () {
        const gate = servicePrincipalMiddleware(makeServicePrincipals("k"), "gateway-secret", {
          window: makeRateWindow(),
          requestsPerMinute: 2,
          now: () => 1_000,
        });
        const send = (url: string, method: string) =>
          gate(ok).pipe(
            Effect.provideService(
              HttpServerRequest.HttpServerRequest,
              HttpServerRequest.fromWeb(
                new Request(`http://localhost${url}`, {
                  method,
                  headers: { "x-sealant-gateway-token": "gateway-secret" },
                }),
              ),
            ),
            Effect.map((response) => response.status),
          );
        const lookup = () => send("/v1/ssh-keys/resolve-principal", "POST");
        expect(yield* lookup()).toBe(200);
        expect(yield* lookup()).toBe(200);
        expect(yield* lookup()).toBe(429);
        // A login flood spent the lookups; a connection already in still opens its channels.
        expect(yield* send("/v1/workspaces/w/ssh-target", "GET")).toBe(200);
        expect(yield* send("/v1/runs", "POST")).toBe(200);
      }),
  );
});
