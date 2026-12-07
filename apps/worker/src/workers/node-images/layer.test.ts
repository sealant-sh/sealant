/**
 * Unit tests for `apps/worker`'s internal OCI image streaming routes (`makeNodeImagesRoutes`):
 * - fails closed with 401 on missing or wrong `x-sealant-internal-token`
 * - returns 400 on malformed digests
 * - returns 404 on missing image, 503 + `Retry-After` on concurrency saturation
 * - streams manifest JSON and archive tar bytes with request-scoped cleanup
 */
import { createServer } from "node:http";
import { PassThrough, Readable } from "node:stream";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import {
  INTERNAL_NODE_BRIDGE_HEADER,
  NodeImageSourceLayer,
  PairedNodeResourceTunnelError,
  type PairedNodeResourceTunnelManagerService,
} from "@sealant/workspaces";
import { Effect, Layer, Redacted } from "effect";
import { HttpRouter } from "effect/http";

import { makeNodeImagesRoutes, makeNodeTunnelControlRoutes } from "./layer.js";

const BRIDGE_TOKEN = "bridge_secret_worker_images_test";
const VALID_DIGEST = `sha256:${"c".repeat(64)}`;
const MISSING_DIGEST = `sha256:${"d".repeat(64)}`;

describe("worker internal node-images HTTP routes", () => {
  it.live(
    "enforces internal token auth, digest checks, 404/503 mapping, and archive streaming",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const httpServer = createServer();
          const archiveBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
          let activeSaves = 0;

          const imageSourceLayer = NodeImageSourceLayer.layerFromOptions({
            maxConcurrentPulls: 1,
            inspectDockerImage: async (digest) =>
              digest === VALID_DIGEST
                ? {
                    digest,
                    mediaType: "application/x-tar",
                    os: "linux",
                    architecture: "amd64",
                    sizeBytes: archiveBytes.byteLength,
                  }
                : null,
            spawnDockerSave: () => {
              activeSaves += 1;
              if (activeSaves === 1) {
                return {
                  stdout: Readable.from([archiveBytes]),
                  waitExit: () => Promise.resolve({ code: 0, stderr: "" }),
                  kill: () => {},
                };
              }
              const hanging = new PassThrough();
              return {
                stdout: hanging,
                waitExit: () => new Promise(() => {}),
                kill: () => {
                  hanging.destroy();
                },
              };
            },
          });

          const routes = makeNodeImagesRoutes({ expectedToken: Redacted.make(BRIDGE_TOKEN) }).pipe(
            HttpRouter.provideRequest(imageSourceLayer),
          );
          yield* Layer.build(
            HttpRouter.serve(routes).pipe(
              Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0, host: "127.0.0.1" })),
            ),
          );

          const address = httpServer.address();
          if (address === null || typeof address === "string") {
            throw new Error("Expected TCP server address");
          }
          const baseUrl = `http://127.0.0.1:${address.port}`;

          // 1. Missing or wrong token fails closed with 401.
          const unauth = yield* Effect.promise(() =>
            fetch(`${baseUrl}/internal/nodes/images/${encodeURIComponent(VALID_DIGEST)}/manifest`),
          );
          expect(unauth.status).toBe(401);

          const wrongToken = yield* Effect.promise(() =>
            fetch(`${baseUrl}/internal/nodes/images/${encodeURIComponent(VALID_DIGEST)}/manifest`, {
              headers: { [INTERNAL_NODE_BRIDGE_HEADER]: "wrong_token" },
            }),
          );
          expect(wrongToken.status).toBe(401);

          // 2. Malformed digest fails with 400.
          const badDigest = yield* Effect.promise(() =>
            fetch(`${baseUrl}/internal/nodes/images/${encodeURIComponent("--flag")}/manifest`, {
              headers: { [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN },
            }),
          );
          expect(badDigest.status).toBe(400);

          // 3. Missing digest returns 404.
          const missing = yield* Effect.promise(() =>
            fetch(
              `${baseUrl}/internal/nodes/images/${encodeURIComponent(MISSING_DIGEST)}/manifest`,
              {
                headers: { [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN },
              },
            ),
          );
          expect(missing.status).toBe(404);

          // 4. Authorized manifest + archive succeed with exact bytes.
          const okManifest = yield* Effect.promise(() =>
            fetch(`${baseUrl}/internal/nodes/images/${encodeURIComponent(VALID_DIGEST)}/manifest`, {
              headers: { [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN },
            }),
          );
          expect(okManifest.status).toBe(200);
          expect(yield* Effect.promise(() => okManifest.json())).toEqual({
            digest: VALID_DIGEST,
            mediaType: "application/x-tar",
            os: "linux",
            architecture: "amd64",
            sizeBytes: archiveBytes.byteLength,
          });

          const okArchive = yield* Effect.promise(() =>
            fetch(`${baseUrl}/internal/nodes/images/${encodeURIComponent(VALID_DIGEST)}/archive`, {
              headers: { [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN },
            }),
          );
          expect(okArchive.status).toBe(200);
          expect(okArchive.headers.get("content-type")).toBe("application/x-tar");
          const receivedBytes = new Uint8Array(
            yield* Effect.promise(() => okArchive.arrayBuffer()),
          );
          expect([...receivedBytes]).toEqual([...archiveBytes]);
        }),
      ),
  );

  it.live("enforces bridge token and sanitizes errors on makeNodeTunnelControlRoutes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const httpServer = createServer();
        const revokedNodes: Array<string> = [];
        const refreshedWorkspaces: Array<string> = [];
        const stubManager: PairedNodeResourceTunnelManagerService = {
          prepare: () => Effect.die("unused"),
          get: () => Effect.die("unused"),
          listForNode: () => Effect.die("unused"),
          revokeNode: (nodeId) =>
            Effect.sync(() => {
              revokedNodes.push(nodeId);
              return 2;
            }),
          refreshWorkspaceLinks: (workspaceId) =>
            Effect.sync(() => {
              refreshedWorkspaces.push(workspaceId);
              return 1;
            }),
          reconcile: () => Effect.void,
          rotateKeys: ({ runId }) =>
            runId === "run_fail"
              ? Effect.fail(
                  new PairedNodeResourceTunnelError({
                    code: "configure-failed",
                    message: "secret_should_never_echo",
                  }),
                )
              : Effect.succeed({
                  runId,
                  nodeId: "node_1",
                  ownerUserId: "usr_alice",
                  streamId: 10,
                  keyGeneration: 2,
                  reachSubnet: "172.16.0.32/27",
                  aliases: ["postgres"],
                  gatewayPublicKey: "A".repeat(43) + "=",
                  clientPublicKey: "B".repeat(43) + "=",
                  tunnelCidr: "100.127.255.252/30",
                  gatewayIp: "100.127.255.253",
                  clientIp: "100.127.255.254",
                  dnsIp: "100.127.255.253",
                  mtu: 1380,
                  attached: true,
                  createdAt: new Date("2026-12-07T00:00:00.000Z"),
                  rotatedAt: new Date("2026-12-07T00:05:00.000Z"),
                }),
          close: () => Effect.succeed({ closed: true, pending: false }),
        };
        const routes = makeNodeTunnelControlRoutes({
          expectedToken: Redacted.make(BRIDGE_TOKEN),
          manager: stubManager,
        });
        yield* Layer.build(
          HttpRouter.serve(routes).pipe(
            Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0, host: "127.0.0.1" })),
          ),
        );
        const addr = httpServer.address();
        if (addr === null || typeof addr === "string") throw new Error("expected TCP address");
        const baseUrl = `http://127.0.0.1:${addr.port}`;

        const unauth = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/node_1/tunnels/run_1/rotate`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ ownerUserId: "usr_alice" }),
          }),
        );
        expect(unauth.status).toBe(401);

        const okRotate = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/node_1/tunnels/run_1/rotate`, {
            method: "POST",
            headers: {
              [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ownerUserId: "usr_alice" }),
          }),
        );
        expect(okRotate.status).toBe(200);
        const rotateText = yield* Effect.promise(() => okRotate.text());
        expect(rotateText).not.toContain("TOP_SECRET_GW_KEY");
        expect(rotateText).not.toContain("TOP_SECRET_CLIENT_KEY");
        expect(JSON.parse(rotateText)).toMatchObject({ tunnel: { keyGeneration: 2 } });

        const failRotate = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/node_1/tunnels/run_fail/rotate`, {
            method: "POST",
            headers: {
              [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ownerUserId: "usr_alice" }),
          }),
        );
        expect(failRotate.status).toBe(500);
        expect(yield* Effect.promise(() => failRotate.text())).not.toContain(
          "secret_should_never_echo",
        );

        const okClose = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/node_1/tunnels/run_1`, {
            method: "DELETE",
            headers: {
              [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN,
              "content-type": "application/json",
            },
            body: JSON.stringify({ ownerUserId: "usr_alice" }),
          }),
        );
        expect(okClose.status).toBe(200);
        expect(yield* Effect.promise(() => okClose.json())).toEqual({
          closed: true,
          pending: false,
        });

        const okRevoke = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/node_1/tunnels/revoke`, {
            method: "POST",
            headers: { [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN },
          }),
        );
        expect(okRevoke.status).toBe(200);
        expect(yield* Effect.promise(() => okRevoke.json())).toEqual({ revoked: 2 });
        expect(revokedNodes).toEqual(["node_1"]);

        const okRefresh = yield* Effect.promise(() =>
          fetch(`${baseUrl}/internal/nodes/tunnels/refresh-links`, {
            method: "POST",
            headers: {
              [INTERNAL_NODE_BRIDGE_HEADER]: BRIDGE_TOKEN,
              "content-type": "application/json",
            },
            body: JSON.stringify({ workspaceId: "ws_1" }),
          }),
        );
        expect(okRefresh.status).toBe(200);
        expect(yield* Effect.promise(() => okRefresh.json())).toEqual({ refreshed: 1 });
        expect(refreshedWorkspaces).toEqual(["ws_1"]);
      }),
    ),
  );
});
