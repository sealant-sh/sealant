/**
 * Internal OCI image streaming HTTP server on `apps/worker` (ADR 0030, SLNT-1583).
 *
 * In `compose.selfhost.yaml`, only the worker mounts `/var/run/docker.sock`, whereas only the API
 * exposes public HTTPS endpoints to paired nodes. This internal listener serves:
 * - `GET /internal/nodes/images/:digest/manifest`
 * - `GET /internal/nodes/images/:digest/archive`
 *
 * Strictly gated on a dedicated constant-time `x-sealant-internal-token` matching
 * `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN`. Only binds when both `SEALANT_WORKER_IMAGE_SERVER_PORT`
 * and `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are set.
 */
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  INTERNAL_NODE_BRIDGE_HEADER,
  isStrictSha256Digest,
  NodeImageBusyError,
  NodeImageInvalidDigestError,
  NodeImageNotFoundError,
  NodeImageSource,
  NodeImageSourceLayer,
  type PairedNodeResourceTunnelError,
  type PairedNodeResourceTunnelManagerService,
  type PairedNodeResourceTunnelStatus,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import {
  HttpRouter,
  type HttpServerError,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { WorkerSettings } from "../../settings/service.js";
import { WorkspaceTargets } from "../workspaces/targets/service.js";

const constantTimeEqual = (actual: string, expected: string): boolean => {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    timingSafeEqual(expectedBuf, expectedBuf);
    return false;
  }
  return timingSafeEqual(actualBuf, expectedBuf);
};

const jsonError = (
  status: number,
  error: string,
  message: string,
  extraHeaders?: Record<string, string>,
) =>
  HttpServerResponse.jsonUnsafe(
    { error, message },
    extraHeaders === undefined ? { status } : { status, headers: extraHeaders },
  );

const verifyInternalBridgeToken = (
  request: HttpServerRequest.HttpServerRequest,
  expectedToken: Redacted.Redacted,
): HttpServerResponse.HttpServerResponse | undefined => {
  const provided = request.headers[INTERNAL_NODE_BRIDGE_HEADER]?.trim();
  const expected = Redacted.value(expectedToken);
  if (
    provided === undefined ||
    provided.length === 0 ||
    expected.length === 0 ||
    !constantTimeEqual(provided, expected)
  ) {
    return jsonError(401, "UnauthorizedError", "Valid internal node bridge token required.");
  }
  return undefined;
};

const decodeDigestParam = (
  rawDigestParam: string | undefined,
):
  | { readonly ok: true; readonly digest: string }
  | { readonly ok: false; readonly response: HttpServerResponse.HttpServerResponse } => {
  let digest: string;
  try {
    digest = decodeURIComponent(rawDigestParam ?? "");
  } catch {
    return {
      ok: false,
      response: jsonError(
        400,
        "BadRequestError",
        "Image digest must match sha256:<64 lowercase hex>.",
      ),
    };
  }
  if (!isStrictSha256Digest(digest)) {
    return {
      ok: false,
      response: jsonError(
        400,
        "BadRequestError",
        "Image digest must match sha256:<64 lowercase hex>.",
      ),
    };
  }
  return { ok: true, digest };
};

export interface NodeImagesRoutesOptions {
  readonly expectedToken: Redacted.Redacted;
}

/**
 * Internal routes exposed on the worker for API-side `NodeImageSourceRemote` pulls.
 * Exported so integration tests can mount these routes on an ephemeral HTTP server.
 */
export const makeNodeImagesRoutes = (
  options: NodeImagesRoutesOptions,
): Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | HttpRouter.Request<"Requires", NodeImageSource>
> => {
  const ManifestRoute = HttpRouter.add(
    "GET",
    "/internal/nodes/images/:digest/manifest",
    (request) =>
      Effect.gen(function* () {
        const authError = verifyInternalBridgeToken(request, options.expectedToken);
        if (authError !== undefined) return authError;

        const params = yield* HttpRouter.params;
        const parsed = decodeDigestParam(params["digest"]);
        if (!parsed.ok) return parsed.response;

        const imageSource = yield* NodeImageSource;
        const result = yield* Effect.result(imageSource.inspectImage(parsed.digest));
        if (Result.isFailure(result)) {
          const failure = result.failure;
          if (failure instanceof NodeImageNotFoundError) {
            return jsonError(404, "NotFoundError", "Image not found.");
          }
          if (failure instanceof NodeImageInvalidDigestError) {
            return jsonError(400, "BadRequestError", failure.message);
          }
          return jsonError(500, "InternalError", failure.message);
        }

        return HttpServerResponse.jsonUnsafe(result.success, {
          status: 200,
          headers: {
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        });
      }),
  );

  const ArchiveRoute = HttpRouter.add("GET", "/internal/nodes/images/:digest/archive", (request) =>
    Effect.gen(function* () {
      const authError = verifyInternalBridgeToken(request, options.expectedToken);
      if (authError !== undefined) return authError;

      const params = yield* HttpRouter.params;
      const parsed = decodeDigestParam(params["digest"]);
      if (!parsed.ok) return parsed.response;

      const imageSource = yield* NodeImageSource;
      // Request-scoped: closes automatically on completion, error, or API disconnect.
      const result = yield* Effect.result(imageSource.streamImageArchive(parsed.digest));
      if (Result.isFailure(result)) {
        const failure = result.failure;
        if (failure instanceof NodeImageNotFoundError) {
          return jsonError(404, "NotFoundError", "Image not found.");
        }
        if (failure instanceof NodeImageInvalidDigestError) {
          return jsonError(400, "BadRequestError", failure.message);
        }
        if (failure instanceof NodeImageBusyError) {
          return jsonError(503, "ServiceUnavailableError", failure.message, {
            "retry-after": String(failure.retryAfterSeconds),
          });
        }
        return jsonError(500, "InternalError", failure.message);
      }

      return HttpServerResponse.stream(result.success, {
        status: 200,
        contentType: "application/x-tar",
        headers: {
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      });
    }),
  );

  return Layer.merge(ManifestRoute, ArchiveRoute);
};

const tunnelOwnerBodySchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
});
const decodeTunnelOwnerBody = Schema.decodeUnknownOption(tunnelOwnerBodySchema);

const refreshLinksBodySchema = Schema.Struct({
  workspaceId: Schema.NonEmptyString,
});
const decodeRefreshLinksBody = Schema.decodeUnknownOption(refreshLinksBodySchema);

const toWireTunnelStatus = (status: PairedNodeResourceTunnelStatus) => ({
  runId: status.runId,
  nodeId: status.nodeId,
  ownerUserId: status.ownerUserId,
  streamId: status.streamId,
  keyGeneration: status.keyGeneration,
  reachSubnet: status.reachSubnet,
  aliases: [...status.aliases],
  gatewayPublicKey: status.gatewayPublicKey,
  clientPublicKey: status.clientPublicKey,
  tunnelCidr: status.tunnelCidr,
  gatewayIp: status.gatewayIp,
  clientIp: status.clientIp,
  dnsIp: status.dnsIp,
  mtu: status.mtu,
  attached: status.attached,
  createdAt: status.createdAt.toISOString(),
  rotatedAt: status.rotatedAt === null ? null : status.rotatedAt.toISOString(),
});

const mapTunnelControlFailure = (failure: PairedNodeResourceTunnelError) => {
  if (failure.code === "unauthorized") {
    return jsonError(403, "unauthorized", "Compute node is not owned by the acting owner.");
  }
  if (failure.code === "not-found") {
    return jsonError(404, "not-found", "No active resource tunnel found for this run.");
  }
  if (failure.code === "offline") {
    return jsonError(503, "offline", "Compute node is offline.");
  }
  if (failure.code === "invalid-policy") {
    return jsonError(400, "invalid-policy", "Resource tunnel request violated network policy.");
  }
  return jsonError(500, failure.code, "Resource tunnel operation failed on worker.");
};

export interface NodeTunnelControlRoutesOptions {
  readonly expectedToken: Redacted.Redacted;
  readonly manager: PairedNodeResourceTunnelManagerService;
}

/**
 * Internal worker routes for API-to-worker paired-node resource tunnel mutations (`rotate`,
 * `close`). Strictly gated on `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` and never returns private keys
 * or raw node error diagnostics.
 */
export const makeNodeTunnelControlRoutes = (
  options: NodeTunnelControlRoutesOptions,
): Layer.Layer<never, never, HttpRouter.HttpRouter> => {
  const RotateRoute = HttpRouter.add(
    "POST",
    "/internal/nodes/:nodeId/tunnels/:runId/rotate",
    (request) =>
      Effect.gen(function* () {
        const authError = verifyInternalBridgeToken(request, options.expectedToken);
        if (authError !== undefined) return authError;
        const params = yield* HttpRouter.params;
        const nodeId = params["nodeId"] ?? "";
        const runId = params["runId"] ?? "";
        if (nodeId.length === 0 || runId.length === 0) {
          return jsonError(400, "invalid-policy", "Missing nodeId or runId.");
        }
        const rawBody = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = decodeTunnelOwnerBody(rawBody);
        if (Option.isNone(decoded)) {
          return jsonError(400, "invalid-policy", "Missing ownerUserId.");
        }
        const result = yield* Effect.result(
          options.manager.rotateKeys({
            nodeId,
            runId,
            ownerUserId: decoded.value.ownerUserId,
          }),
        );
        if (Result.isFailure(result)) {
          return mapTunnelControlFailure(result.failure);
        }
        return HttpServerResponse.jsonUnsafe(
          { tunnel: toWireTunnelStatus(result.success) },
          {
            status: 200,
            headers: {
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            },
          },
        );
      }),
  );

  const CloseRoute = HttpRouter.add("DELETE", "/internal/nodes/:nodeId/tunnels/:runId", (request) =>
    Effect.gen(function* () {
      const authError = verifyInternalBridgeToken(request, options.expectedToken);
      if (authError !== undefined) return authError;
      const params = yield* HttpRouter.params;
      const nodeId = params["nodeId"] ?? "";
      const runId = params["runId"] ?? "";
      if (nodeId.length === 0 || runId.length === 0) {
        return jsonError(400, "invalid-policy", "Missing nodeId or runId.");
      }
      const rawBody = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
      const decoded = decodeTunnelOwnerBody(rawBody);
      if (Option.isNone(decoded)) {
        return jsonError(400, "invalid-policy", "Missing ownerUserId.");
      }
      const result = yield* Effect.result(
        options.manager.close({
          nodeId,
          runId,
          ownerUserId: decoded.value.ownerUserId,
        }),
      );
      if (Result.isFailure(result)) {
        return mapTunnelControlFailure(result.failure);
      }
      return HttpServerResponse.jsonUnsafe(
        { closed: result.success },
        {
          status: 200,
          headers: {
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        },
      );
    }),
  );

  const RevokeRoute = HttpRouter.add("POST", "/internal/nodes/:nodeId/tunnels/revoke", (request) =>
    Effect.gen(function* () {
      const authError = verifyInternalBridgeToken(request, options.expectedToken);
      if (authError !== undefined) return authError;
      const params = yield* HttpRouter.params;
      const nodeId = params["nodeId"] ?? "";
      if (nodeId.length === 0) {
        return jsonError(400, "invalid-policy", "Missing nodeId.");
      }
      const revoked = yield* options.manager.revokeNode(nodeId);
      return HttpServerResponse.jsonUnsafe(
        { revoked },
        {
          status: 200,
          headers: {
            "cache-control": "private, no-store",
            "x-content-type-options": "nosniff",
          },
        },
      );
    }),
  );

  const RefreshLinksRoute = HttpRouter.add(
    "POST",
    "/internal/nodes/tunnels/refresh-links",
    (request) =>
      Effect.gen(function* () {
        const authError = verifyInternalBridgeToken(request, options.expectedToken);
        if (authError !== undefined) return authError;
        const rawBody = yield* request.json.pipe(Effect.catch(() => Effect.succeed(undefined)));
        const decoded = decodeRefreshLinksBody(rawBody);
        if (Option.isNone(decoded)) {
          return jsonError(400, "invalid-policy", "Missing workspaceId.");
        }
        const refreshed = yield* options.manager.refreshWorkspaceLinks(decoded.value.workspaceId);
        return HttpServerResponse.jsonUnsafe(
          { refreshed },
          {
            status: 200,
            headers: {
              "cache-control": "private, no-store",
              "x-content-type-options": "nosniff",
            },
          },
        );
      }),
  );

  return Layer.mergeAll(RotateRoute, CloseRoute, RevokeRoute, RefreshLinksRoute);
};

/**
 * Starts the worker's internal OCI image streaming + paired-node tunnel control HTTP server when
 * both `SEALANT_WORKER_IMAGE_SERVER_PORT` and `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are configured.
 */
export const layer: Layer.Layer<
  never,
  HttpServerError.ServeError,
  WorkerSettings | WorkspaceTargets
> = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const targets = yield* WorkspaceTargets;
    const port = env.SEALANT_WORKER_IMAGE_SERVER_PORT;
    const token = env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN;
    if (port === undefined || token === undefined) {
      return Layer.empty;
    }
    const host = env.SEALANT_WORKER_IMAGE_SERVER_HOST ?? "127.0.0.1";
    const expectedToken = Redacted.make(token);
    const imageRoutes = makeNodeImagesRoutes({ expectedToken }).pipe(
      HttpRouter.provideRequest(NodeImageSourceLayer.layer),
    );
    const routes =
      targets.pairedNodeTunnelManager === undefined
        ? imageRoutes
        : Layer.merge(
            imageRoutes,
            makeNodeTunnelControlRoutes({
              expectedToken,
              manager: targets.pairedNodeTunnelManager,
            }),
          );
    const server = HttpRouter.serve(routes).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { host, port })),
    );
    return Layer.merge(
      server,
      Layer.effectDiscard(
        Effect.logInfo("Worker internal node image and tunnel server listening").pipe(
          Effect.annotateLogs({ host, port }),
        ),
      ),
    );
  }),
);
