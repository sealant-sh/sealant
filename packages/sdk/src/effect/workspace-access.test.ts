/**
 * A person's logins and dotfiles as Effects over one shared client: each call acts for its fiber's
 * `ActingOwner` with its `RequestPriority`, with no client per user, and a live put asks the
 * control plane about placements once, not once per call.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { applyWorkspaceDotfiles } from "./apply-dotfiles.js";
import * as SealantApiClientLayer from "./api-client/layer.js";
import { ActingOwner, RequestPriority } from "./context.js";
import {
  json,
  type RecordedRequest,
  runWire,
  scriptedControlPlane,
  type Route,
} from "./control-plane.fixture.js";
import {
  putWorkspaceCredentials,
  releaseWorkspaceCredentials,
} from "./workspace-credentials.js";

const home = (ownerUserId: string | undefined) => ({
  home: "/home/m4ria0000",
  onBehalfOfUserId: "usr_maria",
  accounts: { claude: { connectedAccountId: `cacc_${ownerUserId ?? "none"}`, name: "default" } },
});

/** The owner a request acts for, from its query or its body. */
const ownerOf = (request: RecordedRequest): string | undefined => {
  const body = request.body;
  const fromBody =
    typeof body === "object" && body !== null && "ownerUserId" in body ? body.ownerUserId : undefined;
  return request.query["ownerUserId"] ?? (typeof fromBody === "string" ? fromBody : undefined);
};

const routes: Route = (request) => {
  const owner = ownerOf(request);
  if (request.method === "GET" && request.path === "/")
    return Effect.succeed(
      json({
        name: "sealant",
        version: "0.0.0",
        docsPath: "/docs",
        openApiPath: "/openapi.json",
        features: { processUser: false, credentialPlacements: true },
      }),
    );
  if (request.method === "POST" && request.path === "/v1/workspaces/ws_1/credentials")
    return Effect.succeed(json({ workspaceId: "ws_1", runId: "run_1", home: home(owner) }));
  if (request.method === "DELETE" && request.path === "/v1/workspaces/ws_1/credentials")
    return Effect.succeed(
      json({ workspaceId: "ws_1", runId: "run_1", home: request.query["home"], released: true }),
    );
  if (request.method === "POST" && request.path === "/v1/workspaces/ws_1/dotfiles")
    return Effect.succeed(json(runWire("queued", { ownerUserId: owner }), 202));
  if (request.method === "GET" && request.path === "/v1/runs/run_1")
    return Effect.succeed(json(runWire("completed", { ownerUserId: owner })));
  if (request.method === "GET" && request.path === "/v1/runs/run_1/timeline")
    return Effect.succeed(json({ items: [] }));
  return undefined;
};

describe("credential placement and dotfiles as Effects", () => {
  it.effect("act for each fiber's owner with its priority, over one shared client", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane(routes);
      const put = putWorkspaceCredentials("ws_1", {
        home: "/home/m4ria0000",
        onBehalfOf: "usr_maria",
        claude: true,
        live: ["cpl_1"],
      });

      const [alice, bob] = yield* Effect.all(
        [
          put.pipe(Effect.provideService(ActingOwner, "usr_alice")),
          put.pipe(
            Effect.provideService(ActingOwner, "usr_bob"),
            Effect.provideService(RequestPriority, "interactive"),
          ),
          releaseWorkspaceCredentials("ws_1", "/home/m4ria0000").pipe(
            Effect.provideService(ActingOwner, "usr_carol"),
          ),
          applyWorkspaceDotfiles("ws_1", {
            onBehalfOf: "usr_maria",
            user: "m4ria0000",
            home: "/home/m4ria0000",
            archives: [{ data: "dGFyYmFsbA==" }],
          }).pipe(
            Effect.provideService(ActingOwner, "usr_dave"),
            Effect.provideService(RequestPriority, "interactive"),
          ),
        ],
        { concurrency: 1 },
      ).pipe(
        Effect.provide(SealantApiClientLayer.layer.pipe(Layer.provideMerge(plane.layer))),
      );

      expect(alice.accounts.claude?.connectedAccountId).toBe("cacc_usr_alice");
      expect(bob.accounts.claude?.connectedAccountId).toBe("cacc_usr_bob");
      const seen = (yield* plane.requests)
        .filter((request) => request.path !== "/")
        .map((request) => [
          request.method,
          request.path,
          ownerOf(request),
          request.headers["x-sealant-request-priority"],
        ]);
      expect(seen).toEqual([
        ["POST", "/v1/workspaces/ws_1/credentials", "usr_alice", "normal"],
        ["POST", "/v1/workspaces/ws_1/credentials", "usr_bob", "interactive"],
        ["DELETE", "/v1/workspaces/ws_1/credentials", "usr_carol", "normal"],
        ["POST", "/v1/workspaces/ws_1/dotfiles", "usr_dave", "interactive"],
        ["GET", "/v1/runs/run_1", "usr_dave", "interactive"],
        ["GET", "/v1/runs/run_1/timeline", "usr_dave", "interactive"],
      ]);
      // Two live puts, one question about placements.
      expect(yield* plane.count("/")).toBe(1);
    }),
  );

  it.effect("refuses a live put, sending nothing, when the control plane keeps no placements", () =>
    Effect.gen(function* () {
      const plane = yield* scriptedControlPlane((request) =>
        request.path === "/"
          ? Effect.succeed(
              json({ name: "sealant", version: "0.0.0", docsPath: "/docs", openApiPath: "/x" }),
            )
          : routes(request),
      );
      const refused = yield* putWorkspaceCredentials("ws_1", {
        home: "/home/m4ria0000",
        onBehalfOf: "usr_maria",
        live: ["cpl_1"],
      }).pipe(
        Effect.flip,
        Effect.provide(SealantApiClientLayer.layer.pipe(Layer.provideMerge(plane.layer))),
      );
      expect(refused).toMatchObject({ code: "credential-placements-unsupported" });
      expect(yield* plane.count("/v1/workspaces/ws_1/credentials")).toBe(0);
    }),
  );
});
