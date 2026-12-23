/**
 * Authenticated read-only OCI image pull proxy for single-box Sealant installs (ADR 0030, SLNT-1583):
 * - `GET /v1/nodes/images/:digest/manifest`: returns local image metadata (size, arch, os).
 * - `GET /v1/nodes/images/:digest/archive`: streams `docker save <digest>` as `application/x-tar`.
 *
 * Security invariants (fail-closed):
 * 1. Strictly authenticated via `Authorization: Bearer <node-token>` (never `?token=`).
 * 2. Digest is validated against `/^sha256:[a-f0-9]{64}$/` before any DB or Docker call.
 * 3. Authorized strictly against Postgres workspace image builds owned by the authenticated node's
 *    `ownerUserId` (`ComputeNodesRepo.isDigestAuthorizedForOwner`) — prevents arbitrary host Docker
 *    image exfiltration and cross-owner image access (uniform 404).
 * 4. Archive and concurrency-slot acquisition are bound directly to the HTTP request scope:
 *    errors (`404`, `503` + `Retry-After`) return before `200`, and completion, failure, or client
 *    disconnect closes the request scope immediately (killing `docker save` / aborting upstream).
 */
import { ComputeNodesRepo } from "@sealant/db";
import {
  isStrictSha256Digest,
  NodeAuthRefusedError,
  NodeImageBusyError,
  NodeImageInvalidDigestError,
  NodeImageNotFoundError,
  NodeImageSource,
  NodePairingService,
} from "@sealant/workspaces";
import { Effect, Layer, Redacted, Result } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

const extractBearerHeader = (request: HttpServerRequest.HttpServerRequest): string | undefined => {
  const raw = request.headers["authorization"]?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  const match = /^Bearer\s+(.+)$/i.exec(raw);
  const token = match?.[1]?.trim();
  return token === undefined || token.length === 0 ? undefined : token;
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

const authenticateAndAuthorizeDigest = (
  request: HttpServerRequest.HttpServerRequest,
  rawDigestParam: string | undefined,
) =>
  Effect.gen(function* () {
    const token = extractBearerHeader(request);
    if (token === undefined) {
      return {
        ok: false as const,
        response: jsonError(
          401,
          "UnauthorizedError",
          "Node image pull requires an Authorization: Bearer node token.",
        ),
      };
    }

    const pairing = yield* NodePairingService;
    const authResult = yield* Effect.result(pairing.authenticateNodeToken(Redacted.make(token)));
    if (Result.isFailure(authResult)) {
      return {
        ok: false as const,
        response:
          authResult.failure instanceof NodeAuthRefusedError
            ? jsonError(401, "UnauthorizedError", authResult.failure.message)
            : jsonError(500, "InternalError", "Failed to authenticate compute node token."),
      };
    }

    let digest: string;
    try {
      digest = decodeURIComponent(rawDigestParam ?? "");
    } catch {
      return {
        ok: false as const,
        response: jsonError(
          400,
          "BadRequestError",
          "Image digest must match sha256:<64 lowercase hex>.",
        ),
      };
    }
    if (!isStrictSha256Digest(digest)) {
      return {
        ok: false as const,
        response: jsonError(
          400,
          "BadRequestError",
          "Image digest must match sha256:<64 lowercase hex>.",
        ),
      };
    }

    const repo = yield* ComputeNodesRepo;
    const authorizedResult = yield* Effect.result(
      repo.isDigestAuthorizedForOwner({
        ownerUserId: authResult.success.ownerUserId,
        nodeId: authResult.success.nodeId,
        scope: authResult.success.scope,
        organizationId: authResult.success.organizationId,
        digest,
      }),
    );
    if (Result.isFailure(authorizedResult)) {
      return {
        ok: false as const,
        response: jsonError(500, "InternalError", "Failed to authorize workspace image digest."),
      };
    }
    if (!authorizedResult.success) {
      return {
        ok: false as const,
        response: jsonError(404, "NotFoundError", "Image not found."),
      };
    }

    return { ok: true as const, digest };
  });

const ImageManifestRoute = HttpRouter.add("GET", "/v1/nodes/images/:digest/manifest", (request) =>
  Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const checked = yield* authenticateAndAuthorizeDigest(request, params["digest"]);
    if (!checked.ok) return checked.response;

    const imageSource = yield* NodeImageSource;
    const manifestResult = yield* Effect.result(imageSource.inspectImage(checked.digest));
    if (Result.isFailure(manifestResult)) {
      const failure = manifestResult.failure;
      if (failure instanceof NodeImageNotFoundError) {
        return jsonError(404, "NotFoundError", "Image not found.");
      }
      if (failure instanceof NodeImageInvalidDigestError) {
        return jsonError(400, "BadRequestError", failure.message);
      }
      return jsonError(500, "InternalError", failure.message);
    }

    return HttpServerResponse.jsonUnsafe(manifestResult.success, {
      status: 200,
      headers: {
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }),
);

const ImageArchiveRoute = HttpRouter.add("GET", "/v1/nodes/images/:digest/archive", (request) =>
  Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const checked = yield* authenticateAndAuthorizeDigest(request, params["digest"]);
    if (!checked.ok) return checked.response;

    const imageSource = yield* NodeImageSource;
    // Bound directly to the HTTP request Scope: held open while the response streams and released
    // immediately on completion, error, or client disconnect (no detached scope leak).
    const openedResult = yield* Effect.result(imageSource.streamImageArchive(checked.digest));
    if (Result.isFailure(openedResult)) {
      const failure = openedResult.failure;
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

    return HttpServerResponse.stream(openedResult.success, {
      status: 200,
      contentType: "application/x-tar",
      headers: {
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  }),
);

export const NodeImagesRoute: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", NodePairingService>
  | HttpRouter.Request<"Requires", ComputeNodesRepo>
  | HttpRouter.Request<"Requires", NodeImageSource>
> = Layer.merge(ImageManifestRoute, ImageArchiveRoute);
