import { createServer, type Server } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ControlPlaneAPI, PersonId, RequestBudget } from "@sealant/api-contracts";
import { Effect, Exit, Layer, Schema, SchemaAST, Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiEndpoint, HttpApiGroup } from "effect/http-api";

import { makeRateWindow } from "../services/budgets.js";
import {
  admitRawRequest,
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "../services/service-principals.js";
import { endpointOwnerSource, RequestBudgetLayer } from "./request-budget.js";

const hasOwner = (ast: SchemaAST.AST) =>
  SchemaAST.isObjects(ast) && ast.propertySignatures.some((p) => p.name === "ownerUserId");

const api = HttpApi.make("admission")
  .add(
    HttpApiGroup.make("requests")
      .add(
        HttpApiEndpoint.post("write", "/write", {
          payload: Schema.Struct({ ownerUserId: PersonId, value: Schema.String }),
          success: Schema.String,
        }),
      )
      .add(
        HttpApiEndpoint.get("read", "/read", {
          query: { ownerUserId: PersonId },
          success: Schema.String,
        }),
      )
      .add(HttpApiEndpoint.get("unowned", "/unowned", { success: Schema.String })),
  )
  .middleware(RequestBudget);

const serve = (limits: { key?: number; owner?: number; unowned?: number; reserve?: number } = {}) =>
  Effect.gen(function* () {
    const reached: string[] = [];
    const handlers = HttpApiBuilder.group(api, "requests", (h) =>
      h
        .handle("write", ({ payload }) =>
          Effect.sync(() => {
            reached.push(payload.ownerUserId);
            return payload.value;
          }),
        )
        .handle("read", ({ query }) =>
          Effect.sync(() => {
            reached.push(query.ownerUserId);
            return "read";
          }),
        )
        .handle("unowned", () =>
          Effect.sync(() => {
            reached.push("unowned");
            return "unowned";
          }),
        ),
    );
    const raw = HttpRouter.add("POST", "/raw", (request) =>
      Effect.gen(function* () {
        const refusal = yield* admitRawRequest();
        if (refusal !== undefined) return refusal;
        return HttpServerResponse.text(yield* request.text);
      }),
    );
    let server: Server | undefined;
    const routes = Layer.mergeAll(
      raw,
      HttpApiBuilder.layer(api).pipe(Layer.provide(handlers), Layer.provide(RequestBudgetLayer)),
    );
    const serviceLayer = HttpRouter.serve(routes, {
      middleware: servicePrincipalMiddleware(makeServicePrincipals("key,other-key"), undefined, {
        window: makeRateWindow(),
        requestsPerMinute: limits.key ?? 100,
        ownerRequestsPerMinute: limits.owner ?? 2,
        unownedRequestsPerMinute: limits.unowned ?? 2,
        interactiveReservePercent: limits.reserve ?? 0,
        now: () => 1000,
      }),
    }).pipe(
      Layer.provide(
        NodeHttpServer.layer(() => (server = createServer()), { port: 0, host: "127.0.0.1" }),
      ),
    );
    const scope = Effect.runSync(Scope.make());
    yield* Layer.buildWithScope(serviceLayer, scope);
    const address = server?.address();
    if (typeof address !== "object" || address === null) throw new Error("expected TCP address");
    const send = (path: string, body?: string, priority = "normal", key = "key") =>
      fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${key}`,
          "content-type": "application/json",
          "x-sealant-request-priority": priority,
        },
        ...(body === undefined ? {} : { body }),
      });
    return { send, reached, close: () => Scope.close(scope, Exit.void) };
  });

const write = (ownerUserId: string) => JSON.stringify({ ownerUserId, value: "body survived" });

const refusal = async (response: Response, bucket: string, limit: number) => {
  expect(response.status).toBe(429);
  expect(response.headers.get("retry-after")).toBe("60");
  expect(await response.json()).toMatchObject({
    _tag: "BudgetExceededError",
    limit,
    retryAfterSeconds: 60,
    refusal: { phase: "before-work", bucket },
  });
};

describe("service request admission over Node HTTP", () => {
  it.live("keeps each owner and ownerless traffic separate, and preserves a JSON body", () =>
    Effect.gen(function* () {
      const s = yield* serve();
      yield* Effect.gen(function* () {
        expect(
          yield* Effect.promise(async () => (await s.send("/write", write("alice"))).json()),
        ).toBe("body survived");
        expect((yield* Effect.promise(() => s.send("/read?ownerUserId=alice"))).status).toBe(200);
        yield* Effect.promise(async () =>
          refusal(await s.send("/write", write("alice")), "owner", 2),
        );
        expect(
          (yield* Effect.promise(() => s.send("/write", write("bob"), "interactive"))).status,
        ).toBe(200);
        expect((yield* Effect.promise(() => s.send("/unowned"))).status).toBe(200);
        expect((yield* Effect.promise(() => s.send("/unowned?ownerUserId=alice"))).status).toBe(
          200,
        );
        yield* Effect.promise(async () =>
          refusal(await s.send("/unowned?ownerUserId=unknown"), "unowned", 2),
        );
        expect(s.reached).toEqual(["alice", "alice", "bob", "unowned", "unowned"]);
      }).pipe(
        Effect.ensuring(
          Effect.gen(function* () {
            yield* s.close();
          }),
        ),
      );
    }),
  );

  it.live(
    "never borrows a query owner for a missing, invalid or malformed declared body owner",
    () =>
      Effect.gen(function* () {
        const s = yield* serve({ unowned: 1 });
        yield* Effect.gen(function* () {
          expect((yield* Effect.promise(() => s.send("/unowned"))).status).toBe(200);
          for (const body of ["{}", '{"ownerUserId":7}', '{"ownerUserId":"rdm:resource"}', "{"]) {
            yield* Effect.promise(async () =>
              refusal(await s.send("/write?ownerUserId=bob", body), "unowned", 1),
            );
          }
          expect(
            (yield* Effect.promise(() => s.send("/write?ownerUserId=alice", write("bob")))).status,
          ).toBe(200);
          expect(s.reached).toEqual(["unowned", "bob"]);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* s.close();
            }),
          ),
        );
      }),
  );

  it.live(
    "leaves reserve for interactive requests at both scope and key, then enforces hard caps",
    () =>
      Effect.gen(function* () {
        const s = yield* serve({ key: 10, owner: 5, unowned: 20, reserve: 20 });
        yield* Effect.gen(function* () {
          for (let i = 0; i < 4; i++)
            expect((yield* Effect.promise(() => s.send("/read?ownerUserId=alice"))).status).toBe(
              200,
            );
          yield* Effect.promise(async () =>
            refusal(await s.send("/read?ownerUserId=alice"), "owner", 4),
          );
          expect(
            (yield* Effect.promise(() => s.send("/write", write("alice"), "interactive"))).status,
          ).toBe(200);
          yield* Effect.promise(async () =>
            refusal(await s.send("/write", write("alice"), "interactive"), "owner", 5),
          );
          expect((yield* Effect.promise(() => s.send("/read?ownerUserId=bob"))).status).toBe(200);
          yield* Effect.promise(async () =>
            refusal(await s.send("/read?ownerUserId=bob"), "key", 8),
          );
          expect(
            (yield* Effect.promise(() => s.send("/write", write("bob"), "interactive"))).status,
          ).toBe(200);
          expect(
            (yield* Effect.promise(() => s.send("/write", write("bob"), "interactive"))).status,
          ).toBe(200);
          yield* Effect.promise(async () =>
            refusal(await s.send("/write", write("bob"), "interactive"), "key", 10),
          );
          expect(
            (yield* Effect.promise(() => s.send("/write", write("alice"), "normal", "other-key")))
              .status,
          ).toBe(200);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* s.close();
            }),
          ),
        );
      }),
  );

  it.live(
    "admits another owner's interactive sends after one owner's flood fills the normal key allowance",
    () =>
      Effect.gen(function* () {
        const s = yield* serve({ key: 20, owner: 10, unowned: 10, reserve: 20 });
        yield* Effect.gen(function* () {
          for (let i = 0; i < 8; i++)
            expect((yield* Effect.promise(() => s.send("/read?ownerUserId=alice"))).status).toBe(
              200,
            );
          for (let i = 0; i < 8; i++)
            yield* Effect.promise(async () =>
              refusal(await s.send("/read?ownerUserId=alice"), "owner", 8),
            );
          yield* Effect.promise(async () =>
            refusal(await s.send("/read?ownerUserId=alice"), "key", 16),
          );
          yield* Effect.promise(async () =>
            refusal(await s.send("/read?ownerUserId=bob"), "key", 16),
          );

          for (let i = 0; i < 4; i++)
            expect(
              yield* Effect.promise(async () =>
                (await s.send("/write", write("bob"), "interactive")).json(),
              ),
            ).toBe("body survived");
          yield* Effect.promise(async () =>
            refusal(await s.send("/write", write("alice"), "interactive"), "key", 20),
          );
          yield* Effect.promise(async () =>
            refusal(await s.send("/write", write("bob"), "interactive"), "key", 20),
          );
          expect(s.reached).toEqual([
            ...Array<string>(8).fill("alice"),
            ...Array<string>(4).fill("bob"),
          ]);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* s.close();
            }),
          ),
        );
      }),
  );

  it.live(
    "keeps disabled budgets off and never turns a tiny normal allowance into an unlimited one",
    () =>
      Effect.gen(function* () {
        const unlimited = yield* serve({ key: 0, owner: 0, unowned: 0, reserve: 99 });
        yield* Effect.gen(function* () {
          for (let i = 0; i < 5; i++)
            expect(
              (yield* Effect.promise(() => unlimited.send("/read?ownerUserId=alice"))).status,
            ).toBe(200);
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* unlimited.close();
            }),
          ),
        );
        const tiny = yield* serve({ key: 1, owner: 1, reserve: 99 });
        yield* Effect.gen(function* () {
          expect((yield* Effect.promise(() => tiny.send("/read?ownerUserId=alice"))).status).toBe(
            200,
          );
          yield* Effect.promise(async () =>
            refusal(await tiny.send("/read?ownerUserId=bob"), "key", 1),
          );
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* tiny.close();
            }),
          ),
        );
      }),
  );

  it.live(
    "admits raw stdin as ownerless without consuming its bytes and protects unknown paths by key",
    () =>
      Effect.gen(function* () {
        const s = yield* serve({ key: 4, unowned: 1 });
        yield* Effect.gen(function* () {
          expect(
            yield* Effect.promise(async () =>
              (await s.send("/raw?ownerUserId=alice", "stdin\nbytes")).text(),
            ),
          ).toBe("stdin\nbytes");
          yield* Effect.promise(async () => refusal(await s.send("/raw", "other"), "unowned", 1));
          expect((yield* Effect.promise(() => s.send("/does-not-exist"))).status).toBe(404);
          expect((yield* Effect.promise(() => s.send("/does-not-exist"))).status).toBe(404);
          yield* Effect.promise(async () => refusal(await s.send("/does-not-exist"), "key", 4));
        }).pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              yield* s.close();
            }),
          ),
        );
      }),
  );
});

describe("control-plane admission declaration", () => {
  it("declares typed 429 everywhere and recognizes every current owner schema", () => {
    for (const group of Object.values(ControlPlaneAPI.groups))
      for (const endpoint of Object.values(group.endpoints)) {
        expect(endpoint.middlewares.has(RequestBudget), endpoint.name).toBe(true);
        const schemas = [...endpoint.payload.values()].flatMap((payload) => payload.schemas);
        // Non-object request parts currently contain no person fields. Fail on a new structural
        // shape so admission must be taught how to find its authoritative owner.
        for (const schema of [
          ...schemas,
          ...(endpoint.query === undefined ? [] : [endpoint.query]),
        ]) {
          expect(["Objects", "String"], endpoint.name).toContain(schema.ast["_tag"]);
        }
        const expected = schemas.some((s) => hasOwner(s.ast))
          ? "body"
          : endpoint.query !== undefined && hasOwner(endpoint.query.ast)
            ? "query"
            : "unowned";
        expect(endpointOwnerSource(endpoint), endpoint.name).toBe(expected);
      }
  });
});

describe("an owner admission no authentication gate installed", () => {
  it.live("refuses a raw route with 401", () =>
    Effect.gen(function* () {
      const response = yield* admitRawRequest("alice");
      expect(response?.status).toBe(401);
    }),
  );

  it("refuses an API endpoint before its handler runs", async () => {
    const reached: string[] = [];
    const handlers = HttpApiBuilder.group(api, "requests", (h) =>
      h
        .handle("write", () => Effect.sync(() => (reached.push("write"), "write")))
        .handle("read", () => Effect.sync(() => (reached.push("read"), "read")))
        .handle("unowned", () => Effect.sync(() => (reached.push("unowned"), "unowned"))),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      HttpApiBuilder.layer(api).pipe(
        Layer.provide(handlers),
        Layer.provide(RequestBudgetLayer),
        Layer.provide(HttpServer.layerServices),
      ),
    );
    try {
      const response = await handler(new Request("http://localhost/unowned"));
      expect(response.status).toBe(401);
      expect(await response.json()).toMatchObject({ _tag: "UnauthorizedError" });
      expect(reached).toEqual([]);
    } finally {
      await dispose();
    }
  });
});
