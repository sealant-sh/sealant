import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { observedMain } from "@sealant/observability";
import { ConfigProvider, Effect, Exit, Layer, Logger, Runtime } from "effect";
import { HttpClient } from "effect/http";
import { vi } from "vitest";

// The module used to refuse a misconfigured start with `process.exit(78)` at import, which killed
// any test that imported it. It must build nothing and exit nothing until its layer is launched.
const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
  throw new Error(`process.exit(${String(code)}) at import`);
});
const { ApiStartupError, REQUEST_SERVICES_READY, ServedAppLayer, StartupChecksLayer } =
  await import("./server.js");

const configWith = (env: Record<string, string>) =>
  ConfigProvider.layer(ConfigProvider.fromEnvRecord(env));

describe("the API root", () => {
  it("imports without exiting the process, whatever its configuration", () => {
    expect(exit).not.toHaveBeenCalled();
  });

  it.live("serves every route group on one build of the request services", () =>
    Effect.gen(function* () {
      const lines: Array<string> = [];
      const capture = Logger.make(({ message }) => {
        lines.push(Array.isArray(message) ? message.map(String).join(" ") : String(message));
      });
      // The pool is lazy: nothing connects to this database while the graph is built.
      yield* Layer.build(
        ServedAppLayer.pipe(
          Layer.provideMerge(NodeHttpServer.layerTest),
          Layer.provide(Logger.layer([capture])),
          Layer.provide(configWith({ DATABASE_URL: "postgres://sealant@127.0.0.1:1/sealant" })),
        ),
      ).pipe(
        Effect.flatMap((context) =>
          // The contract routes and a raw route are both mounted beneath the one build.
          Effect.gen(function* () {
            const client = yield* HttpClient.HttpClient;
            const openapi = yield* client.get("/openapi.json");
            const docs = yield* client.get("/docs");
            const unauthedNodeConnect = yield* client.get("/v1/nodes/connect");
            const unauthedNodeImage = yield* client.get(
              `/v1/nodes/images/sha256:${"a".repeat(64)}/manifest`,
            );
            expect([
              openapi.status,
              docs.status,
              unauthedNodeConnect.status,
              unauthedNodeImage.status,
            ]).toEqual([200, 200, 401, 401]);
          }).pipe(Effect.provideContext(context)),
        ),
      );
      // Five `provideRequest` calls built the request services five times, each with its own Boat
      // control runtimes, resource runtime host and telemetry layers.
      expect(lines.filter((line) => line.includes(REQUEST_SERVICES_READY))).toHaveLength(1);
    }),
  );

  it.effect("refuses an unkeyed production start with a typed error that exits 78", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        Layer.build(StartupChecksLayer.pipe(Layer.provide(configWith({ NODE_ENV: "production" })))),
      );
      expect(Exit.isFailure(result)).toBe(true);
      const error = Exit.isFailure(result) ? result.cause.reasons[0] : undefined;
      const failure = error !== undefined && "error" in error ? error.error : undefined;
      expect(failure).toBeInstanceOf(ApiStartupError);
      expect(Runtime.getErrorExitCode(failure)).toBe(78);
    }),
  );

  it.effect("exits 78 on a refused start through the entrypoint's observedMain", () =>
    Effect.gen(function* () {
      // What `index.ts` runs: the launch wrapped in observedMain, then runMain's default teardown.
      const ended = yield* Effect.exit(
        Layer.launch(
          StartupChecksLayer.pipe(Layer.provide(configWith({ NODE_ENV: "production" }))),
        ).pipe(observedMain),
      );
      const codes: Array<number> = [];
      Runtime.defaultTeardown(ended, (code) => codes.push(code));
      expect(codes).toEqual([78]);
    }),
  );

  it.effect("refuses capture origins that carry a path", () =>
    Effect.gen(function* () {
      const result = yield* Effect.exit(
        Layer.build(
          StartupChecksLayer.pipe(
            Layer.provide(
              configWith({
                SEALANT_SERVICE_KEYS: "a-service-key",
                SEALANT_CAPTURE_ALLOWED_ENDPOINTS: "https://capture.example/with-a-path",
              }),
            ),
          ),
        ),
      );
      expect(Exit.isFailure(result)).toBe(true);
    }),
  );

  it.effect("starts with service keys", () =>
    Layer.build(
      StartupChecksLayer.pipe(
        Layer.provide(configWith({ NODE_ENV: "production", SEALANT_SERVICE_KEYS: "a,b" })),
      ),
    ),
  );
});
