import { createServer, type Server } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { ControlPlaneAPI, type RequestRefusal, type RequestBudget } from "@sealant/api-contracts";
import { Effect, Exit, type FileSystem, Layer, type Path, Scope, Tracer } from "effect";
import { type Etag, type HttpPlatform, HttpRouter, HttpServer } from "effect/http";
import { type HttpApi, HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { testApiEnv } from "../config/api-env.fixture.js";
import type { ApiEnv } from "../config/service.js";
import {
  admitEveryOwner,
  CurrentPrincipal,
  makeServicePrincipals,
  RequestOwnerAdmission,
  servicePrincipalMiddleware,
  type RequestPrincipal,
} from "../services/service-principals.js";
import { RequestBudgetLayer } from "./request-budget.js";
import { RequestRefusalLayer } from "./request-refusal.js";

type ControlPlaneGroups =
  typeof ControlPlaneAPI extends HttpApi.HttpApi<string, infer G> ? G : never;
type ControlPlaneGroupName = ControlPlaneGroups["identifier"];
type ControlPlaneHandlers = HttpApiGroup.ToService<"sealantControlPlaneApi", ControlPlaneGroups>;

interface ControlPlaneOptions<Tested extends ControlPlaneGroupName, Provided> {
  readonly handlers?: Layer.Layer<
    HttpApiGroup.Service<"sealantControlPlaneApi", Tested>,
    never,
    RequestRefusal | RequestBudget | HttpRouter.Request.From<"Requires", Provided | ApiEnv>
  >;
  /** What the handlers need for each request, as the API provides it (`provideRequest`). */
  readonly provides: Layer.Layer<Provided, unknown>;
  /** The API's settings, as variables; none set when absent. */
  readonly env?: Readonly<Record<string, string>>;
  readonly groups?: ReadonlyArray<Tested>;
  readonly reached?: (endpoint: string) => void;
  /** Raw `HttpRouter` routes merged with the `ControlPlaneAPI` routes before `provideRequest` (A25). */
  readonly extraRoutes?: Layer.Layer<
    never,
    unknown,
    HttpRouter.HttpRouter | HttpRouter.Request.From<"Requires", Provided | ApiEnv>
  >;
}

/** What a Node HTTP server layer provides the routes it serves. */
type NodeServed = Layer.Success<ReturnType<typeof NodeHttpServer.layer>>;

/**
 * The routes `controlPlane` builds: what `HttpApiBuilder.layer` needs from its server, less the
 * per-request services `provides` and the test settings supply.
 */
type ControlPlaneRoutes<Provided> = Layer.Layer<
  never,
  unknown,
  Exclude<
    | Etag.Generator
    | HttpRouter.HttpRouter
    | FileSystem.FileSystem
    | HttpPlatform.HttpPlatform
    | Path.Path
    | HttpRouter.Request.From<"Requires", Provided | ApiEnv>,
    HttpRouter.Request.From<"Requires", Provided | ApiEnv>
  >
>;

const controlPlane = <Tested extends ControlPlaneGroupName, Provided>(
  options: ControlPlaneOptions<Tested, Provided>,
): ControlPlaneRoutes<Provided> => {
  const tested: ReadonlyArray<string> = options.groups ?? [];
  const spies = Object.values(ControlPlaneAPI.groups)
    .filter((group) => !tested.includes(group.identifier))
    .map((group) =>
      HttpApiBuilder.group(
        ControlPlaneAPI,
        group.identifier,
        (handlers) =>
          // The builder is typed per endpoint name; driven untyped to stub them all without naming
          // each.
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handler builder is typed per endpoint name; this stubs every endpoint of the group by name at runtime.
          Object.keys(group.endpoints).reduce(
            (acc, endpoint) =>
              // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the handler builder is typed per endpoint name; this stubs every endpoint of the group by name at runtime.
              (acc as { handle: (n: string, h: unknown) => unknown }).handle(endpoint, () =>
                Effect.sync(() => options.reached?.(endpoint)).pipe(
                  Effect.andThen(Effect.die("not under test")),
                ),
              ),
            handlers as unknown,
          ) as never,
      ),
    );
  const handlers: Layer.Layer<
    ControlPlaneHandlers,
    never,
    RequestRefusal | RequestBudget | HttpRouter.Request.From<"Requires", Provided | ApiEnv>
  > = Layer.mergeAll(Layer.empty, ...spies, options.handlers ?? Layer.empty);
  const apiLayer = HttpApiBuilder.layer(ControlPlaneAPI).pipe(
    Layer.provide(handlers),
    Layer.provide(RequestRefusalLayer),
    Layer.provide(RequestBudgetLayer),
  );
  const merged =
    options.extraRoutes === undefined ? apiLayer : Layer.merge(apiLayer, options.extraRoutes);
  return merged.pipe(
    HttpRouter.provideRequest(Layer.merge(options.provides, testApiEnv(options.env))),
  );
};

/**
 * The real `ControlPlaneAPI` as a web handler, with its request refusal and `principal` as the one
 * the transport gate admitted. `handlers` serves the `groups` under test and must need nothing but
 * the request refusal, so a test that forgets to provide a service does not compile. Every
 * endpoint of every other group is a spy that calls `reached` with its name, then fails as not
 * under test.
 */
export const serveControlPlane = <Tested extends ControlPlaneGroupName = never, Provided = never>(
  options: ControlPlaneOptions<Tested, Provided> & { readonly principal?: RequestPrincipal },
) =>
  HttpRouter.toWebHandler(controlPlane(options).pipe(Layer.provide(HttpServer.layerServices)), {
    // Stands in for the transport gate: the principal it admitted, and no owner budget.
    middleware: (app) =>
      app.pipe(
        Effect.provideService(CurrentPrincipal, options.principal ?? { kind: "service" }),
        Effect.provideService(RequestOwnerAdmission, admitEveryOwner),
      ),
  });

/** The routes `serveControlPlane` serves, to put behind a gate of a test's own. */
export const controlPlaneRoutes = controlPlane;

/**
 * `routes` behind the real transport gate, which admits `serviceKey` as a service and refuses
 * every other bearer with `401`, listening on a loopback port as a client outside the process
 * reaches it.
 */
export const gateControlPlane = async (
  // A build error (settings the test refused) fails the test with it.
  routes: Layer.Layer<never, unknown, HttpRouter.HttpRouter | NodeServed>,
  serviceKey: string,
  /** The server's tracer; absent, Effect's own, which exports nothing. */
  tracer?: Tracer.Tracer,
) => {
  let server: Server | undefined;
  const served = HttpRouter.serve(routes, {
    middleware: servicePrincipalMiddleware(makeServicePrincipals(serviceKey)),
  }).pipe(
    // Only built for its server: nothing reads the context it builds.
    Layer.provide(
      NodeHttpServer.layer(() => (server = createServer()), { port: 0, host: "127.0.0.1" }),
    ),
  );
  const layer =
    tracer === undefined
      ? served
      : served.pipe(Layer.provide(Layer.succeed(Tracer.Tracer, tracer)));
  const scope = Effect.runSync(Scope.make());
  await Effect.runPromise(Layer.buildWithScope(layer, scope));
  const address = server?.address();
  if (typeof address !== "object" || address === null) throw new Error("expected a TCP address");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () => Effect.runPromise(Scope.close(scope, Exit.void)),
  };
};
