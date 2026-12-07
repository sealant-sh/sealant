/**
 * End-to-end HTTP tests for the authenticated single-box OCI image pull proxy
 * (`GET /v1/nodes/images/:digest/manifest` & `GET /v1/nodes/images/:digest/archive`)
 * behind `servicePrincipalMiddleware` (fail-closed).
 */
import { createServer } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { describe, expect, it } from "@effect/vitest";
import { ComputeNodesRepoMemory } from "@sealant/db";
import {
  NodeImageBusyError,
  NodeImageSource,
  NodeImageSourceMemory,
  NodePairingService,
  NodePairingServiceLayer,
} from "@sealant/workspaces";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";

import {
  makeServicePrincipals,
  servicePrincipalMiddleware,
} from "../../services/service-principals.js";
import { NodeImagesRoute } from "./nodes.images.js";

const SERVICE_KEY = "sk_test_node_images_secret";
const ALICE_DIGEST = `sha256:${"a".repeat(64)}`;
const BOB_DIGEST = `sha256:${"b".repeat(64)}`;
const ARBITRARY_HOST_DIGEST = `sha256:${"f".repeat(64)}`;

const decodeManifest = Schema.decodeUnknownSync(
  Schema.Struct({
    digest: Schema.String,
    mediaType: Schema.String,
    os: Schema.String,
    architecture: Schema.String,
    sizeBytes: Schema.Number,
  }),
);

const startImagesServer = (options?: { readonly busyArchive?: boolean }) =>
  Effect.gen(function* () {
    const httpServer = createServer();
    const repoLayer = ComputeNodesRepoMemory.layerMemoryWith({
      authorizedDigests: [
        { ownerUserId: "usr_alice", digest: ALICE_DIGEST },
        { ownerUserId: "usr_bob", digest: BOB_DIGEST },
      ],
    });
    const pairingLayer = NodePairingServiceLayer.layerNoDeps.pipe(Layer.provide(repoLayer));
    const archiveBytes = new Uint8Array([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef]);
    const imageSourceLayer =
      options?.busyArchive === true
        ? Layer.succeed(
            NodeImageSource,
            NodeImageSource.of({
              inspectImage: (digest) =>
                Effect.succeed({
                  digest,
                  mediaType: "application/x-tar",
                  os: "linux",
                  architecture: "amd64",
                  sizeBytes: archiveBytes.byteLength,
                }),
              streamImageArchive: () =>
                Effect.fail(
                  new NodeImageBusyError({
                    message: "Too many concurrent node image pulls in progress.",
                    retryAfterSeconds: 7,
                  }),
                ),
            }),
          )
        : NodeImageSourceMemory.layerMemoryWith(
            new Map([
              [
                ALICE_DIGEST,
                {
                  manifest: {
                    digest: ALICE_DIGEST,
                    mediaType: "application/x-tar",
                    os: "linux",
                    architecture: "amd64",
                    sizeBytes: archiveBytes.byteLength,
                  },
                  bytes: archiveBytes,
                },
              ],
              [
                BOB_DIGEST,
                {
                  manifest: {
                    digest: BOB_DIGEST,
                    mediaType: "application/x-tar",
                    os: "linux",
                    architecture: "amd64",
                    sizeBytes: archiveBytes.byteLength,
                  },
                  bytes: archiveBytes,
                },
              ],
              [
                ARBITRARY_HOST_DIGEST,
                {
                  manifest: {
                    digest: ARBITRARY_HOST_DIGEST,
                    mediaType: "application/x-tar",
                    os: "linux",
                    architecture: "amd64",
                    sizeBytes: archiveBytes.byteLength,
                  },
                  bytes: archiveBytes,
                },
              ],
            ]),
          );

    const requestServices = Layer.mergeAll(repoLayer, pairingLayer, imageSourceLayer);
    const routesLayer = NodeImagesRoute.pipe(HttpRouter.provideRequest(requestServices));
    const authGate = servicePrincipalMiddleware(makeServicePrincipals(SERVICE_KEY));

    const served = Layer.merge(
      HttpRouter.serve(routesLayer, { middleware: (app) => authGate(app) }).pipe(
        Layer.provide(NodeHttpServer.layer(() => httpServer, { port: 0 })),
      ),
      pairingLayer,
    );

    const ctx = yield* Layer.build(served);
    const address = httpServer.address();
    if (address === null || typeof address === "string") {
      throw new Error("Expected TCP server address");
    }
    const pairing = yield* Effect.provideContext(NodePairingService, ctx);
    const minted = yield* pairing.createPairing({ ownerUserId: "usr_alice", name: "alice-pc" });
    const exchanged = yield* pairing.exchangePairing({ code: minted.code });
    return {
      baseUrl: `http://127.0.0.1:${address.port}`,
      aliceToken: Redacted.value(exchanged.token),
      aliceNodeId: exchanged.node.id,
      archiveBytes,
      pairing,
    };
  });

describe("paired compute node OCI image pull proxy routes", () => {
  it.live(
    "enforces bearer-only auth, strict digest regex, owner-scoped authorization, and tar streaming",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { baseUrl, aliceToken, aliceNodeId, archiveBytes, pairing } =
            yield* startImagesServer();

          // 1. Unauthenticated and ?token= query auth fail closed with 401.
          const unauthed = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/manifest`),
          );
          expect(unauthed.status).toBe(401);

          const queryToken = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/manifest?token=${aliceToken}`),
          );
          expect(queryToken.status).toBe(401);

          const badBearer = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/manifest`, {
              headers: { authorization: "Bearer slnt_node_bogus" },
            }),
          );
          expect(badBearer.status).toBe(401);

          // 2. Invalid digests (tag ref, flag, uppercase) fail closed with 400.
          for (const badDigest of ["alpine:latest", "--help", `sha256:${"A".repeat(64)}`]) {
            const badRes = yield* Effect.promise(() =>
              fetch(`${baseUrl}/v1/nodes/images/${encodeURIComponent(badDigest)}/manifest`, {
                headers: { authorization: `Bearer ${aliceToken}` },
              }),
            );
            expect(badRes.status).toBe(400);
          }

          // 3. Foreign owner's digest and arbitrary host Docker image digest return uniform 404.
          for (const forbidden of [BOB_DIGEST, ARBITRARY_HOST_DIGEST]) {
            const manifestRes = yield* Effect.promise(() =>
              fetch(`${baseUrl}/v1/nodes/images/${forbidden}/manifest`, {
                headers: { authorization: `Bearer ${aliceToken}` },
              }),
            );
            expect(manifestRes.status).toBe(404);

            const archiveRes = yield* Effect.promise(() =>
              fetch(`${baseUrl}/v1/nodes/images/${forbidden}/archive`, {
                headers: { authorization: `Bearer ${aliceToken}` },
              }),
            );
            expect(archiveRes.status).toBe(404);
          }

          // 4. Alice's authorized digest succeeds for both raw and URL-encoded colon forms.
          for (const pathDigest of [ALICE_DIGEST, encodeURIComponent(ALICE_DIGEST)]) {
            const manifestRes = yield* Effect.promise(() =>
              fetch(`${baseUrl}/v1/nodes/images/${pathDigest}/manifest`, {
                headers: { authorization: `Bearer ${aliceToken}` },
              }),
            );
            expect(manifestRes.status).toBe(200);
            expect(manifestRes.headers.get("cache-control")).toBe("private, no-store");
            const manifest = decodeManifest(yield* Effect.promise(() => manifestRes.json()));
            expect(manifest).toEqual({
              digest: ALICE_DIGEST,
              mediaType: "application/x-tar",
              os: "linux",
              architecture: "amd64",
              sizeBytes: archiveBytes.byteLength,
            });
          }

          // 5. Archive streams exact tar bytes.
          const archiveRes = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/archive`, {
              headers: { authorization: `Bearer ${aliceToken}` },
            }),
          );
          expect(archiveRes.status).toBe(200);
          expect(archiveRes.headers.get("content-type")).toContain("application/x-tar");
          const downloaded = new Uint8Array(yield* Effect.promise(() => archiveRes.arrayBuffer()));
          expect([...downloaded]).toEqual([...archiveBytes]);

          // 6. After node revocation, the same node token immediately fails closed with 401.
          yield* pairing.revokeNode({ nodeId: aliceNodeId, ownerUserId: "usr_alice" });
          const afterRevoke = yield* Effect.promise(() =>
            fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/manifest`, {
              headers: { authorization: `Bearer ${aliceToken}` },
            }),
          );
          expect(afterRevoke.status).toBe(401);
        }),
      ),
  );

  it.live("returns 503 with Retry-After before streaming when image pull concurrency is full", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { baseUrl, aliceToken } = yield* startImagesServer({ busyArchive: true });
        const busyRes = yield* Effect.promise(() =>
          fetch(`${baseUrl}/v1/nodes/images/${ALICE_DIGEST}/archive`, {
            headers: { authorization: `Bearer ${aliceToken}` },
          }),
        );
        expect(busyRes.status).toBe(503);
        expect(busyRes.headers.get("retry-after")).toBe("7");
      }),
    ),
  );
});
