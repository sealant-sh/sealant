/**
 * Tests for the Effect SDK `Nodes` service (`pair`, `list`, `get`, `revoke` acting for
 * `ActingOwner`) and `buildCreateWorkspaceRequest` `nodeId` / `nodeRuntime` lowering.
 */
import { describe, expect, it } from "@effect/vitest";
import { NodeNotFoundError } from "@sealant/api-contracts";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import { claudeCode } from "../../index.js";
import { buildCreateWorkspaceRequest } from "../../internal/blueprint.js";
import * as SealantConfigLayer from "../config/layer.js";
import { ActingOwner } from "../context.js";
import * as NodesLayer from "./layer.js";
import { Nodes } from "./service.js";

const BASE_URL = "http://sealant.invalid";

const sampleTunnel = (ownerUserId: string, keyGeneration = 1) => ({
  runId: "run_1",
  nodeId: "node_1",
  ownerUserId,
  streamId: 1001,
  keyGeneration,
  reachSubnet: "10.220.1.32/27",
  aliases: ["postgres"],
  gatewayPublicKey: "A".repeat(43) + "=",
  clientPublicKey: "B".repeat(43) + "=",
  tunnelCidr: "100.127.255.252/30",
  gatewayIp: "100.127.255.253",
  clientIp: "100.127.255.254",
  dnsIp: "100.127.255.253",
  mtu: 1380,
  attached: true,
  createdAt: "2026-12-07T00:00:00.000Z",
  rotatedAt: keyGeneration > 1 ? "2026-12-07T00:05:00.000Z" : null,
});

const sampleNode = (
  id: string,
  ownerUserId: string,
  scope: "personal" | "organization" = "personal",
) => ({
  id,
  ownerUserId,
  scope,
  organizationId: "org_sealant",
  name: "workstation",
  status: "online" as const,
  connected: true,
  capabilities: {
    runtimes: ["docker", "host-vm"] as const,
    os: "linux",
    arch: "x86_64",
    cpuCount: 16,
    memoryBytes: 64 * 1024 ** 3,
    diskFreeBytes: 500 * 1024 ** 3,
    cachedImageDigests: [],
    nodeAgentVersion: "0.40.0",
    memoryAvailableBytes: 42 * 1024 ** 3,
    cpuLoad1m: 1.25,
    activeWorkspaces: 2,
    maxWorkspaces: 8,
    draining: false,
  },
  lastSeenAt: "2026-12-07T00:00:00.000Z",
  revokedAt: null,
  createdAt: "2026-12-07T00:00:00.000Z",
  updatedAt: "2026-12-07T00:00:00.000Z",
});

const decodePairPayload = Schema.decodeUnknownSync(
  Schema.Struct({
    ownerUserId: Schema.String,
    name: Schema.String,
    scope: Schema.optionalKey(Schema.Literals(["personal", "organization"])),
    organizationId: Schema.optional(Schema.NullOr(Schema.String)),
  }),
);

describe("Nodes Effect service", () => {
  it.effect("sends owner-scoped pair, list, get, and revoke requests for ActingOwner", () =>
    Effect.gen(function* () {
      const seen: Array<{
        readonly method: string;
        readonly url: string;
        readonly body?: unknown;
      }> = [];

      const stubClient = HttpClient.make((request) =>
        Effect.sync(() => {
          const body: unknown =
            request.body["_tag"] === "Uint8Array"
              ? JSON.parse(new TextDecoder().decode(request.body.body))
              : undefined;
          const url = Option.getOrElse(
            HttpClientRequest.toUrl(request),
            () => new URL(request.url),
          );
          seen.push({ method: request.method, url: url.toString(), body });
          if (request.method === "POST" && url.pathname === "/v1/nodes/pairings") {
            const parsed = decodePairPayload(body);
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  pairingId: "pair_1",
                  ownerUserId: parsed.ownerUserId,
                  scope: parsed.scope ?? "personal",
                  organizationId: parsed.organizationId ?? "org_sealant",
                  name: parsed.name,
                  code: "slnt_pair_secret_code",
                  expiresAt: "2026-12-07T00:05:00.000Z",
                }),
                { status: 201, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (request.method === "GET" && url.pathname === "/v1/nodes") {
            const owner = url.searchParams.get("ownerUserId") ?? "";
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ nodes: [sampleNode("node_1", owner)] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (request.method === "GET" && url.pathname === "/v1/nodes/node_missing") {
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({ _tag: "NodeNotFoundError", message: "Node not found." }),
                { status: 404, headers: { "content-type": "application/json" } },
              ),
            );
          }
          if (request.method === "GET" && url.pathname === "/v1/nodes/node_1") {
            const owner = url.searchParams.get("ownerUserId") ?? "";
            return HttpClientResponse.fromWeb(
              request,
              new Response(JSON.stringify({ node: sampleNode("node_1", owner) }), {
                status: 200,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          if (request.method === "DELETE" && url.pathname === "/v1/nodes/node_1") {
            const owner = url.searchParams.get("ownerUserId") ?? "";
            return HttpClientResponse.fromWeb(
              request,
              new Response(
                JSON.stringify({
                  node: { ...sampleNode("node_1", owner), status: "revoked", connected: false },
                  disconnected: true,
                }),
                { status: 200, headers: { "content-type": "application/json" } },
              ),
            );
          }
          return HttpClientResponse.fromWeb(request, new Response("Not found", { status: 404 }));
        }),
      );

      const testLayer = NodesLayer.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            SealantConfigLayer.layer({ baseUrl: BASE_URL, ownerUserId: "usr_default" }),
            Layer.succeed(HttpClient.HttpClient, stubClient),
          ),
        ),
      );

      yield* Effect.gen(function* () {
        const nodes = yield* Nodes;

        const paired = yield* nodes
          .pair({ name: "alice-pc", organizationId: "org_sealant", ttlSeconds: 300 })
          .pipe(Effect.provideService(ActingOwner, "usr_alice"));
        expect(paired.code).toBe("slnt_pair_secret_code");
        expect(paired.ownerUserId).toBe("usr_alice");

        const listed = yield* nodes.list().pipe(Effect.provideService(ActingOwner, "usr_bob"));
        expect(listed).toHaveLength(1);
        expect(listed[0]?.ownerUserId).toBe("usr_bob");

        const got = yield* nodes
          .get("node_1")
          .pipe(Effect.provideService(ActingOwner, "usr_alice"));
        expect(got.id).toBe("node_1");
        expect(got.connected).toBe(true);

        const missing = yield* Effect.result(
          nodes.get("node_missing").pipe(Effect.provideService(ActingOwner, "usr_alice")),
        );
        expect(Result.isFailure(missing)).toBe(true);
        if (Result.isFailure(missing)) {
          expect(missing.failure).toBeInstanceOf(NodeNotFoundError);
        }

        const revoked = yield* nodes
          .revoke("node_1")
          .pipe(Effect.provideService(ActingOwner, "usr_alice"));
        expect(revoked.disconnected).toBe(true);
        expect(revoked.node.status).toBe("revoked");
      }).pipe(Effect.provide(testLayer));

      expect(
        seen.map(
          (call) => `${call.method} ${new URL(call.url).pathname}${new URL(call.url).search}`,
        ),
      ).toEqual([
        "POST /v1/nodes/pairings",
        "GET /v1/nodes?ownerUserId=usr_bob",
        "GET /v1/nodes/node_1?ownerUserId=usr_alice",
        "GET /v1/nodes/node_missing?ownerUserId=usr_alice",
        "DELETE /v1/nodes/node_1?ownerUserId=usr_alice",
      ]);
    }),
  );

  it.effect(
    "sends owner-scoped listTunnels, getTunnel, rotateTunnelKeys, and closeTunnel requests",
    () =>
      Effect.gen(function* () {
        const seen: Array<string> = [];

        const stubClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = Option.getOrElse(
              HttpClientRequest.toUrl(request),
              () => new URL(request.url),
            );
            seen.push(`${request.method} ${url.pathname}${url.search}`);
            const owner = url.searchParams.get("ownerUserId") ?? "";
            if (request.method === "GET" && url.pathname === "/v1/nodes/node_1/tunnels") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ tunnels: [sampleTunnel(owner, 1)] }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (request.method === "GET" && url.pathname === "/v1/nodes/node_1/tunnels/run_1") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ tunnel: sampleTunnel(owner, 1) }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (
              request.method === "POST" &&
              url.pathname === "/v1/nodes/node_1/tunnels/run_1/rotate"
            ) {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ tunnel: sampleTunnel(owner, 2) }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            if (request.method === "DELETE" && url.pathname === "/v1/nodes/node_1/tunnels/run_1") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    runId: "run_1",
                    nodeId: "node_1",
                    closed: true,
                    pending: false,
                  }),
                  {
                    status: 200,
                    headers: { "content-type": "application/json" },
                  },
                ),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response(null, { status: 404 }));
          }),
        );

        const testLayer = NodesLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SealantConfigLayer.layer({ baseUrl: BASE_URL }),
              Layer.succeed(HttpClient.HttpClient, stubClient),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const nodes = yield* Nodes;
          const tunnels = yield* nodes
            .listTunnels("node_1")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(tunnels).toHaveLength(1);
          expect(tunnels[0]?.streamId).toBe(1001);

          const got = yield* nodes
            .getTunnel("node_1", "run_1")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(got.keyGeneration).toBe(1);

          const rotated = yield* nodes
            .rotateTunnelKeys("node_1", "run_1")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(rotated.keyGeneration).toBe(2);
          expect(rotated.rotatedAt).not.toBeNull();

          const closed = yield* nodes
            .closeTunnel("node_1", "run_1")
            .pipe(Effect.provideService(ActingOwner, "usr_alice"));
          expect(closed.closed).toBe(true);
          expect(closed.pending).toBe(false);
        }).pipe(Effect.provide(testLayer));

        expect(seen).toEqual([
          "GET /v1/nodes/node_1/tunnels?ownerUserId=usr_alice",
          "GET /v1/nodes/node_1/tunnels/run_1?ownerUserId=usr_alice",
          "POST /v1/nodes/node_1/tunnels/run_1/rotate?ownerUserId=usr_alice",
          "DELETE /v1/nodes/node_1/tunnels/run_1?ownerUserId=usr_alice",
        ]);
      }),
  );
});

describe("buildCreateWorkspaceRequest with paired compute nodes", () => {
  const config = {
    hostLocal: { ownerUserId: "usr_alice", registryId: "local" },
  };

  it("lowers nodeId and nodeRuntime into paired-node target and top-level nodeId", () => {
    const { payload } = buildCreateWorkspaceRequest(
      {
        repository: "github.com/sealant-sh/mend",
        harness: claudeCode(),
        nodeId: "node_alice_1",
        nodeRuntime: "host-vm",
      },
      config,
    );

    expect(payload.nodeId).toBe("node_alice_1");
    expect(payload.spec.target.runtime).toEqual({ family: "paired-node", mode: "require" });
    expect(payload.spec.runtime).toMatchObject({
      nodeId: "node_alice_1",
      nodeRuntime: "host-vm",
    });
  });

  it("accepts ADR 0030 syntax { nodeId, runtime: 'docker' | 'host-vm' } and lowers to paired-node", () => {
    const dockerReq = buildCreateWorkspaceRequest(
      {
        repository: "github.com/sealant-sh/mend",
        harness: claudeCode(),
        nodeId: "node_alice_1",
        runtime: "docker",
      },
      config,
    );
    expect(dockerReq.payload.nodeId).toBe("node_alice_1");
    expect(dockerReq.payload.spec.target.runtime).toEqual({
      family: "paired-node",
      mode: "require",
    });
    expect(dockerReq.payload.spec.runtime).toMatchObject({
      nodeId: "node_alice_1",
      nodeRuntime: "docker",
    });

    const vmReq = buildCreateWorkspaceRequest(
      {
        repository: "github.com/sealant-sh/mend",
        harness: claudeCode(),
        nodeId: "node_alice_1",
        runtime: "host-vm",
      },
      config,
    );
    expect(vmReq.payload.nodeId).toBe("node_alice_1");
    expect(vmReq.payload.spec.target.runtime).toEqual({
      family: "paired-node",
      mode: "require",
    });
    expect(vmReq.payload.spec.runtime).toMatchObject({
      nodeId: "node_alice_1",
      nodeRuntime: "host-vm",
    });
  });

  it("refuses non-node runtime with nodeId, conflicting runtime+nodeRuntime, docker+requireVmIsolation, or nodeRuntime without nodeId", () => {
    expect(() =>
      buildCreateWorkspaceRequest(
        {
          repository: "github.com/sealant-sh/mend",
          harness: claudeCode(),
          runtime: "boat",
          nodeId: "node_alice_1",
        },
        config,
      ),
    ).toThrow(/paired-node|docker|host-vm/);

    expect(() =>
      buildCreateWorkspaceRequest(
        {
          repository: "github.com/sealant-sh/mend",
          harness: claudeCode(),
          runtime: "docker",
          nodeRuntime: "host-vm",
          nodeId: "node_alice_1",
        },
        config,
      ),
    ).toThrow(/conflict|nodeRuntime/);

    expect(() =>
      buildCreateWorkspaceRequest(
        {
          repository: "github.com/sealant-sh/mend",
          harness: claudeCode(),
          runtime: "docker",
          nodeId: "node_alice_1",
          networkPolicy: { mode: "standard", requireVmIsolation: true, policyHash: "a".repeat(64) },
        },
        config,
      ),
    ).toThrow(/requireVmIsolation|host-vm/);

    expect(() =>
      buildCreateWorkspaceRequest(
        {
          repository: "github.com/sealant-sh/mend",
          harness: claudeCode(),
          nodeRuntime: "host-vm",
        },
        config,
      ),
    ).toThrow(/nodeId/);
  });

  it.effect(
    "grants, renews, and revokes owner-scoped local attach tickets through Nodes Effect service",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ readonly method: string; readonly url: string }> = [];
        const stubClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = Option.getOrElse(
              HttpClientRequest.toUrl(request),
              () => new URL(request.url),
            );
            seen.push({ method: request.method, url: url.toString() });
            if (url.pathname === "/v1/nodes/node_1/local-tickets/grant") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ accepted: true, ticketId: "tkt_1", nodeId: "node_1" }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (url.pathname === "/v1/nodes/node_1/local-tickets/renew") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({ renewed: true, ticketId: "tkt_1", nodeId: "node_1" }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (url.pathname === "/v1/nodes/node_1/local-tickets/revoke") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(JSON.stringify({ nodeId: "node_1", revokedCount: 1, online: true }), {
                  status: 200,
                  headers: { "content-type": "application/json" },
                }),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("Not found", { status: 404 }));
          }),
        );

        const testLayer = NodesLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SealantConfigLayer.layer({ baseUrl: BASE_URL, ownerUserId: "usr_default" }),
              Layer.succeed(HttpClient.HttpClient, stubClient),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const nodes = yield* Nodes;
          const expiresAt = new Date(Date.now() + 30_000).toISOString();
          const leaseExpiresAt = new Date(Date.now() + 60_000).toISOString();
          const granted = yield* nodes.grantLocalTicket("node_1", {
            ticketId: "tkt_1",
            ticketHash: "b".repeat(64),
            kind: "service",
            runId: "run_1",
            workspaceId: "ws_1",
            clientSessionId: "mend_ses_1",
            target: "port:5173",
            expiresAt,
          });
          expect(granted).toEqual({ accepted: true, ticketId: "tkt_1", nodeId: "node_1" });

          const renewed = yield* nodes.renewLocalTicket("node_1", {
            ticketId: "tkt_1",
            leaseExpiresAt,
          });
          expect(renewed).toEqual({ renewed: true, ticketId: "tkt_1", nodeId: "node_1" });

          const revoked = yield* nodes.revokeLocalTickets("node_1", {
            clientSessionId: "mend_ses_1",
          });
          expect(revoked).toEqual({ nodeId: "node_1", revokedCount: 1, online: true });
        }).pipe(Effect.provideService(ActingOwner, "usr_alice"), Effect.provide(testLayer));

        expect(seen).toEqual([
          {
            method: "POST",
            url: `${BASE_URL}/v1/nodes/node_1/local-tickets/grant?ownerUserId=usr_alice`,
          },
          {
            method: "POST",
            url: `${BASE_URL}/v1/nodes/node_1/local-tickets/renew?ownerUserId=usr_alice`,
          },
          {
            method: "POST",
            url: `${BASE_URL}/v1/nodes/node_1/local-tickets/revoke?ownerUserId=usr_alice`,
          },
        ]);
      }),
  );

  it.effect(
    "sends fence notices, exports preservations, and discards preservations through Nodes Effect service",
    () =>
      Effect.gen(function* () {
        const seen: Array<{ readonly method: string; readonly url: string }> = [];
        const patchBase64 = Buffer.from("diff --git a/a.txt b/a.txt\n").toString("base64");
        const stubClient = HttpClient.make((request) =>
          Effect.sync(() => {
            const url = Option.getOrElse(
              HttpClientRequest.toUrl(request),
              () => new URL(request.url),
            );
            seen.push({ method: request.method, url: url.toString() });
            if (url.pathname === "/v1/nodes/node_1/fence-notice") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    nodeId: "node_1",
                    online: true,
                    outcome: "preserved",
                    hasUnsavedChanges: true,
                    preservationId: "pres_1",
                    changedFileCount: 1,
                    changedFiles: ["a.txt"],
                    byteSize: 27,
                    summary: "1 file changed",
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (url.pathname === "/v1/nodes/node_1/preservations/pres_1/export") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    nodeId: "node_1",
                    online: true,
                    found: true,
                    preservationId: "pres_1",
                    format: "git-patch",
                    encoding: "base64",
                    data: patchBase64,
                    byteSize: 27,
                    changedFiles: ["a.txt"],
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            if (url.pathname === "/v1/nodes/node_1/preservations/pres_1") {
              return HttpClientResponse.fromWeb(
                request,
                new Response(
                  JSON.stringify({
                    nodeId: "node_1",
                    online: true,
                    discarded: true,
                    preservationId: "pres_1",
                  }),
                  { status: 200, headers: { "content-type": "application/json" } },
                ),
              );
            }
            return HttpClientResponse.fromWeb(request, new Response("Not found", { status: 404 }));
          }),
        );

        const testLayer = NodesLayer.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              SealantConfigLayer.layer({ baseUrl: BASE_URL, ownerUserId: "usr_default" }),
              Layer.succeed(HttpClient.HttpClient, stubClient),
            ),
          ),
        );

        yield* Effect.gen(function* () {
          const nodes = yield* Nodes;
          const fenced = yield* nodes.sendFenceNotice("node_1", {
            workspaceId: "ws_1",
            runId: "run_1",
            fencedEpoch: 5,
            baseCaptureN: 14,
            reason: "offline-takeover",
          });
          expect(fenced).toMatchObject({
            nodeId: "node_1",
            online: true,
            outcome: "preserved",
            hasUnsavedChanges: true,
            preservationId: "pres_1",
          });

          const exported = yield* nodes.exportPreservation("node_1", "pres_1", { maxBytes: 65536 });
          expect(exported).toMatchObject({
            nodeId: "node_1",
            online: true,
            found: true,
            preservationId: "pres_1",
            format: "git-patch",
            data: patchBase64,
          });

          const discarded = yield* nodes.discardPreservation("node_1", "pres_1");
          expect(discarded).toEqual({
            nodeId: "node_1",
            online: true,
            discarded: true,
            preservationId: "pres_1",
          });
        }).pipe(Effect.provideService(ActingOwner, "usr_alice"), Effect.provide(testLayer));

        expect(seen).toEqual([
          {
            method: "POST",
            url: `${BASE_URL}/v1/nodes/node_1/fence-notice?ownerUserId=usr_alice`,
          },
          {
            method: "POST",
            url: `${BASE_URL}/v1/nodes/node_1/preservations/pres_1/export?ownerUserId=usr_alice`,
          },
          {
            method: "DELETE",
            url: `${BASE_URL}/v1/nodes/node_1/preservations/pres_1?ownerUserId=usr_alice`,
          },
        ]);
      }),
  );
});
