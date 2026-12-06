import { createServer, type Server } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import {
  type AccessTokenRepo,
  type ControlPlaneEventBus,
  ControlPlaneEventBusLayer,
  type WorkspaceRepo,
  type WorkspaceRuntimeInstanceRepo,
  type WorkspaceSessionRepo,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  WorkspaceCaptureDrainRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import type { ForwardEndpoint } from "@sealant/sdk/internal/forward";
import type { SealantRuntime } from "@sealant/workspaces";
import { type Duration, Effect, Exit, Layer, Scope } from "effect";
import { HttpMiddleware, HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";

import { testApiServices } from "../../config/api-env.fixture.js";
import * as ExecutorAnswersLayer from "../../services/executor-answers/layer.js";
import { ExecutorAnswers } from "../../services/executor-answers/service.js";

export const FORWARD_SERVICE_KEY = "slt_forward_v2_service_key";

export interface ServedCore {
  readonly baseUrl: string;
  readonly close: () => Promise<void>;
}

const previousReleaseGate = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (!new URL(request.url, "http://localhost").pathname.endsWith("/forward/v2")) {
      return yield* app;
    }
    return HttpServerResponse.jsonUnsafe(
      {
        _tag: "UnauthorizedError",
        message:
          "This control plane requires authentication: present a service key as a bearer token.",
      },
      { status: 401 },
    );
  }),
);

export const serveForwardRoutes = async (options: {
  /** What the forward routes read for each request. */
  readonly services: Layer.Layer<
    | AccessTokenRepo
    | SealantRuntime
    | WorkspaceRepo
    | WorkspaceRuntimeInstanceRepo
    | WorkspaceRuntimeLaunchRepo
    | WorkspaceRuntimeRemainsRepo
    | WorkspaceSessionRepo
  >;
  readonly release: "current" | "previous";
  readonly requestsPerMinute: number;
  /** The bus revocations arrive on; one in memory that announces nothing when not given. */
  readonly bus?: Layer.Layer<ControlPlaneEventBus>;
  /** How often the forward sockets are pinged; the routes' default when not given. */
  readonly pingEvery?: Duration.Input;
  /** Anything else each request should run with, such as a logger that records. */
  readonly requestLayer?: Layer.Layer<never>;
}): Promise<ServedCore> => {
  const [
    { servicePrincipalMiddleware, makeServicePrincipals },
    budgets,
    upgrade,
    v2,
    legacy,
    sockets,
  ] = await Promise.all([
    import("../../services/service-principals.js"),
    import("../../services/budgets.js"),
    import("./forward-upgrade.js"),
    import("./workspaces.forward-v2.js"),
    import("./workspaces.ws.js"),
    import("../web-sockets.js"),
  ]);
  const pingEvery = options.pingEvery;
  const liveness =
    pingEvery === undefined
      ? Layer.empty
      : Layer.succeed(sockets.WebSocketLiveness, {
          pingEvery,
          highWaterBytes: sockets.SEND_HIGH_WATER_BYTES,
          stallLimit: sockets.SEND_STALL_LIMIT,
        });
  const routes = (
    options.release === "current"
      ? Layer.mergeAll(legacy.WorkspaceForwardRoute, v2.WorkspaceForwardV2Route)
      : legacy.WorkspaceForwardRoute
  ).pipe(
    HttpRouter.provideRequest(
      Layer.mergeAll(
        testApiServices({ SEALANT_SERVICE_KEYS: FORWARD_SERVICE_KEY }),
        Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
        options.services,
        options.bus ?? ControlPlaneEventBusLayer.layerMemory,
        liveness,
        options.requestLayer ?? Layer.empty,
      ),
    ),
  );
  const gate = servicePrincipalMiddleware(makeServicePrincipals(FORWARD_SERVICE_KEY), undefined, {
    window: budgets.makeRateWindow(),
    requestsPerMinute: options.requestsPerMinute,
  });
  let server: Server | undefined;
  const layer = HttpRouter.serve(routes, {
    middleware: options.release === "current" ? gate : (app) => previousReleaseGate(gate(app)),
  }).pipe(
    Layer.provide(Layer.succeed(ExecutorAnswers, Effect.runSync(ExecutorAnswersLayer.make))),
    Layer.provideMerge(
      NodeHttpServer.layer(() => (server = upgrade.captureUpgradeHeads(createServer())), {
        port: 0,
      }),
    ),
  );
  const scope = Effect.runSync(Scope.make());
  await Effect.runPromise(Layer.buildWithScope(layer, scope));
  const address = server?.address();
  if (typeof address !== "object" || address === null) throw new Error("expected a TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};

export const asForwardService = (baseUrl: string, ownerUserId: string): ForwardEndpoint => ({
  baseUrl,
  apiKey: FORWARD_SERVICE_KEY,
  ownerUserId,
});

export const eventually = async (condition: () => boolean, withinMs = 3_000) => {
  const deadline = Date.now() + withinMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${withinMs} ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
