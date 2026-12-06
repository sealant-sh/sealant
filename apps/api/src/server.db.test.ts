/**
 * The shipped API assembly builds and closes: `serverOver` is exactly what `ServerLayer` launches
 * (observability, the startup checks and log, the probes, the startup jobs against the database,
 * then the served routes), here over a test listener and a disposable, migrated Postgres instead
 * of the real port. Gated on SEALANT_TEST_DATABASE_URL.
 */
import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Context, Effect, Layer } from "effect";
import { HttpClient } from "effect/http";

import { serverOver } from "./server.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

describe.skipIf(DATABASE_URL === undefined)("the shipped API assembly (Postgres)", () => {
  it.live(
    "builds in production order over a test listener, serves its routes, and closes",
    () =>
      Effect.gen(function* () {
        // One listener object: the assembly serves on it, and its client is aimed at it.
        const listener = NodeHttpServer.layerTest;
        const assembly = Layer.merge(serverOver(listener), listener).pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromEnvRecord({
                DATABASE_URL: DATABASE_URL ?? "",
                SEALANT_SERVICE_KEYS: "a-service-key",
              }),
            ),
          ),
        );
        const status = yield* Effect.scoped(
          Effect.gen(function* () {
            const context = yield* Layer.build(assembly);
            const client = Context.get(context, HttpClient.HttpClient);
            const response = yield* client.get("/openapi.json");
            return response.status;
          }),
        );
        // Reaching here means the scope closed: every finalizer of the assembly ran.
        expect(status).toBe(200);
      }),
    60_000,
  );
});
