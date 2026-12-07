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
} from "@sealant/workspaces";
import { Effect, Layer, Redacted, Result } from "effect";
import {
  HttpRouter,
  type HttpServerError,
  type HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { WorkerSettings } from "../../settings/service.js";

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

/**
 * Starts the worker's internal OCI image streaming HTTP server when both
 * `SEALANT_WORKER_IMAGE_SERVER_PORT` and `SEALANT_INTERNAL_NODE_BRIDGE_TOKEN` are configured.
 */
export const layer: Layer.Layer<never, HttpServerError.ServeError, WorkerSettings> = Layer.unwrap(
  Effect.gen(function* () {
    const env = yield* WorkerSettings;
    const port = env.SEALANT_WORKER_IMAGE_SERVER_PORT;
    const token = env.SEALANT_INTERNAL_NODE_BRIDGE_TOKEN;
    if (port === undefined || token === undefined) {
      return Layer.empty;
    }
    const host = env.SEALANT_WORKER_IMAGE_SERVER_HOST ?? "127.0.0.1";
    const routes = makeNodeImagesRoutes({ expectedToken: Redacted.make(token) }).pipe(
      HttpRouter.provideRequest(NodeImageSourceLayer.layer),
    );
    const server = HttpRouter.serve(routes).pipe(
      Layer.provide(NodeHttpServer.layer(createServer, { host, port })),
    );
    return Layer.merge(
      server,
      Layer.effectDiscard(
        Effect.logInfo("Worker internal node image server listening").pipe(
          Effect.annotateLogs({ host, port }),
        ),
      ),
    );
  }),
);
