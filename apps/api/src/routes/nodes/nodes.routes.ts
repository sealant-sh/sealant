/**
 * Paired compute node pairing and management routes (ADR 0030):
 * - `POST /v1/nodes/pairings`: service-key-protected mint of a 5-min single-use pairing code.
 * - `POST /v1/nodes/pairings/exchange`: single-use code exchange returning the node bearer once.
 * - `GET /v1/nodes?ownerUserId=...`: service-key-protected list merged with live `NodeWssHub` state.
 * - `DELETE /v1/nodes/:nodeId?ownerUserId=...`: revokes credentials and severs live WSS (4001).
 */
import { NodeHttpServerRequest } from "@effect/platform-node";
import type { ComputeNode } from "@sealant/db";
import {
  NODE_WS_CLOSE_REVOKED,
  NodeNotFoundError,
  NodePairingInvalidError,
  NodePairingService,
  NodeWssHub,
  type NodeConnectionSnapshot,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

import { admitRawRequest, requireServiceKeyOr } from "../../services/service-principals.js";

const createPairingBodySchema = Schema.Struct({
  ownerUserId: Schema.NonEmptyString,
  organizationId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  name: Schema.NonEmptyString,
  ttlSeconds: Schema.optionalKey(Schema.Int),
});

const exchangePairingBodySchema = Schema.Struct({
  code: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NonEmptyString),
});

const decodeCreateBody = Schema.decodeUnknownOption(createPairingBodySchema);
const decodeExchangeBody = Schema.decodeUnknownOption(exchangePairingBodySchema);

/** Strict byte cap for pairing HTTP JSON bodies (including chunked requests without content-length). */
export const MAX_NODE_PAIRING_BODY_BYTES = 4096;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

type BoundedJsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "too-large" | "invalid-json" };

const readBoundedJsonBody = (
  request: HttpServerRequest.HttpServerRequest,
  maxBytes: number,
): Effect.Effect<BoundedJsonBodyResult> =>
  Effect.gen(function* () {
    const contentLengthHeader = request.headers["content-length"];
    if (contentLengthHeader !== undefined) {
      const parsedLength = Number(contentLengthHeader);
      if (!Number.isInteger(parsedLength) || parsedLength < 0) {
        return { ok: false as const, reason: "invalid-json" as const };
      }
      if (parsedLength > maxBytes) {
        return { ok: false as const, reason: "too-large" as const };
      }
    }

    const incoming = NodeHttpServerRequest.toIncomingMessage(request);
    // Read bounded bytes directly from IncomingMessage so an early 413 pauses the readable side
    // without destroying the underlying TCP socket before the 413 + Connection: close flushes.
    const collected = yield* Effect.callback<
      { readonly chunks: ReadonlyArray<Uint8Array>; readonly total: number },
      "too-large" | "invalid-json"
    >((resume) => {
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      let done = false;

      const cleanup = () => {
        incoming.off("data", onData);
        incoming.off("end", onEnd);
        incoming.off("error", onError);
        incoming.off("aborted", onAborted);
      };
      const finish = (
        effect: Effect.Effect<
          { readonly chunks: ReadonlyArray<Uint8Array>; readonly total: number },
          "too-large" | "invalid-json"
        >,
      ) => {
        if (done) return;
        done = true;
        cleanup();
        resume(effect);
      };
      const onData = (chunk: Buffer | string) => {
        const bytes = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
        total += bytes.byteLength;
        if (total > maxBytes) {
          incoming.pause();
          finish(Effect.fail("too-large" as const));
          return;
        }
        chunks.push(bytes);
      };
      const onEnd = () => finish(Effect.succeed({ chunks, total }));
      const onError = () => finish(Effect.fail("invalid-json" as const));
      const onAborted = () => finish(Effect.fail("invalid-json" as const));

      incoming.on("data", onData);
      incoming.on("end", onEnd);
      incoming.on("error", onError);
      incoming.on("aborted", onAborted);
      incoming.resume();

      return Effect.sync(() => {
        done = true;
        cleanup();
      });
    }).pipe(Effect.result);

    if (Result.isFailure(collected)) {
      return { ok: false as const, reason: collected.failure };
    }

    const { chunks, total } = collected.success;
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }

    try {
      const text = utf8Decoder.decode(merged);
      return { ok: true as const, value: JSON.parse(text) as unknown };
    } catch {
      return { ok: false as const, reason: "invalid-json" as const };
    }
  });

const bodyErrorResponse = (reason: "too-large" | "invalid-json") =>
  reason === "too-large"
    ? HttpServerResponse.jsonUnsafe(
        {
          error: "PayloadTooLargeError",
          message: `Request body exceeds the ${MAX_NODE_PAIRING_BODY_BYTES}-byte limit.`,
        },
        { status: 413, headers: { connection: "close" } },
      )
    : HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Request body must be valid JSON." },
        { status: 400 },
      );

const unauthorizedResponse = () =>
  HttpServerResponse.jsonUnsafe(
    { error: "UnauthorizedError", message: "This route requires a service key." },
    { status: 401 },
  );

const formatNodeView = (node: ComputeNode, live: NodeConnectionSnapshot | undefined) => ({
  id: node.id,
  ownerUserId: node.ownerUserId,
  organizationId: node.organizationId,
  name: node.name,
  status: node.revokedAt !== null ? "revoked" : live !== undefined ? "online" : node.status,
  connected: live !== undefined,
  capabilities: live?.capabilities ?? node.capabilitiesJson ?? null,
  lastSeenAt: (live?.lastHeartbeatAt ?? node.lastSeenAt)?.toISOString() ?? null,
  revokedAt: node.revokedAt?.toISOString() ?? null,
  createdAt: node.createdAt.toISOString(),
  updatedAt: node.updatedAt.toISOString(),
});

const CreatePairingRoute = HttpRouter.add("POST", "/v1/nodes/pairings", (request) =>
  Effect.gen(function* () {
    const authCheck = yield* Effect.result(requireServiceKeyOr(() => "unauthorized" as const));
    if (Result.isFailure(authCheck)) return unauthorizedResponse();

    const body = yield* readBoundedJsonBody(request, MAX_NODE_PAIRING_BODY_BYTES);
    if (!body.ok) return bodyErrorResponse(body.reason);
    const decoded = decodeCreateBody(body.value);
    if (Option.isNone(decoded)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Invalid node pairing request payload." },
        { status: 400 },
      );
    }
    const payload = decoded.value;
    const budgetRefusal = yield* admitRawRequest(payload.ownerUserId);
    if (budgetRefusal !== undefined) return budgetRefusal;

    const pairing = yield* NodePairingService;
    const createdResult = yield* Effect.result(
      pairing.createPairing({
        ownerUserId: payload.ownerUserId,
        ...(payload.organizationId === undefined ? {} : { organizationId: payload.organizationId }),
        name: payload.name,
        ...(payload.ttlSeconds === undefined ? {} : { ttlSeconds: payload.ttlSeconds }),
      }),
    );
    if (Result.isFailure(createdResult)) {
      const failure = createdResult.failure;
      const status = failure instanceof NodePairingInvalidError ? 400 : 500;
      return HttpServerResponse.jsonUnsafe(
        {
          error:
            failure instanceof NodePairingInvalidError
              ? "NodePairingInvalidError"
              : "InternalError",
          message: failure.message,
        },
        { status },
      );
    }
    const created = createdResult.success;
    return HttpServerResponse.jsonUnsafe(
      {
        pairingId: created.pairingId,
        ownerUserId: created.ownerUserId,
        organizationId: created.organizationId,
        name: created.name,
        code: Redacted.value(created.code),
        expiresAt: created.expiresAt.toISOString(),
      },
      { status: 201 },
    );
  }),
);

const ExchangePairingRoute = HttpRouter.add("POST", "/v1/nodes/pairings/exchange", (request) =>
  Effect.gen(function* () {
    const body = yield* readBoundedJsonBody(request, MAX_NODE_PAIRING_BODY_BYTES);
    if (!body.ok) return bodyErrorResponse(body.reason);
    const decoded = decodeExchangeBody(body.value);
    if (Option.isNone(decoded)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Invalid pairing exchange payload." },
        { status: 400 },
      );
    }
    const payload = decoded.value;
    const pairing = yield* NodePairingService;
    const exchangedResult = yield* Effect.result(
      pairing.exchangePairing({
        code: Redacted.make(payload.code),
        ...(payload.name === undefined ? {} : { name: payload.name }),
      }),
    );
    if (Result.isFailure(exchangedResult)) {
      const failure = exchangedResult.failure;
      const status =
        failure instanceof NodePairingInvalidError
          ? failure.reason === "invalid-name"
            ? 400
            : 401
          : 500;
      return HttpServerResponse.jsonUnsafe(
        {
          error:
            failure instanceof NodePairingInvalidError
              ? "NodePairingInvalidError"
              : "InternalError",
          message: failure.message,
        },
        { status },
      );
    }
    const exchanged = exchangedResult.success;
    return HttpServerResponse.jsonUnsafe(
      {
        node: formatNodeView(exchanged.node, undefined),
        tokenId: exchanged.tokenId,
        token: Redacted.value(exchanged.token),
      },
      { status: 201 },
    );
  }),
);

const ListNodesRoute = HttpRouter.add("GET", "/v1/nodes", (request) =>
  Effect.gen(function* () {
    const authCheck = yield* Effect.result(requireServiceKeyOr(() => "unauthorized" as const));
    if (Result.isFailure(authCheck)) return unauthorizedResponse();

    const url = new URL(request.url, "http://localhost");
    const ownerUserId = url.searchParams.get("ownerUserId")?.trim() ?? "";
    if (ownerUserId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Query parameter 'ownerUserId' is required." },
        { status: 400 },
      );
    }
    const budgetRefusal = yield* admitRawRequest(ownerUserId);
    if (budgetRefusal !== undefined) return budgetRefusal;

    const pairing = yield* NodePairingService;
    const hub = yield* NodeWssHub;
    const listedResult = yield* Effect.result(pairing.listNodes(ownerUserId));
    if (Result.isFailure(listedResult)) {
      return HttpServerResponse.jsonUnsafe(
        { error: "InternalError", message: listedResult.failure.message },
        { status: 500 },
      );
    }
    const nodes = yield* Effect.forEach(listedResult.success, (node) =>
      Effect.map(hub.connectionInfo(node.id), (live) => formatNodeView(node, live)),
    );
    return HttpServerResponse.jsonUnsafe({ nodes }, { status: 200 });
  }),
);

const RevokeNodeRoute = HttpRouter.add("DELETE", "/v1/nodes/:nodeId", (request) =>
  Effect.gen(function* () {
    const authCheck = yield* Effect.result(requireServiceKeyOr(() => "unauthorized" as const));
    if (Result.isFailure(authCheck)) return unauthorizedResponse();

    const url = new URL(request.url, "http://localhost");
    const ownerUserId = url.searchParams.get("ownerUserId")?.trim() ?? "";
    if (ownerUserId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Query parameter 'ownerUserId' is required." },
        { status: 400 },
      );
    }
    const budgetRefusal = yield* admitRawRequest(ownerUserId);
    if (budgetRefusal !== undefined) return budgetRefusal;

    const params = yield* HttpRouter.params;
    const nodeId = params["nodeId"] ?? "";
    if (nodeId.length === 0) {
      return HttpServerResponse.jsonUnsafe(
        { error: "BadRequestError", message: "Path parameter 'nodeId' is required." },
        { status: 400 },
      );
    }

    const pairing = yield* NodePairingService;
    const hub = yield* NodeWssHub;
    const revokedResult = yield* Effect.result(pairing.revokeNode({ nodeId, ownerUserId }));
    if (Result.isFailure(revokedResult)) {
      const failure = revokedResult.failure;
      const status = failure instanceof NodeNotFoundError ? 404 : 500;
      return HttpServerResponse.jsonUnsafe(
        {
          error: failure instanceof NodeNotFoundError ? "NodeNotFoundError" : "InternalError",
          message: failure.message,
        },
        { status },
      );
    }
    const disconnected = yield* hub.disconnectNode(nodeId, NODE_WS_CLOSE_REVOKED, "revoked");
    return HttpServerResponse.jsonUnsafe(
      { node: formatNodeView(revokedResult.success, undefined), disconnected },
      { status: 200 },
    );
  }),
);

export const NodeManagementRoutes: Layer.Layer<
  never,
  never,
  | HttpRouter.HttpRouter
  | HttpRouter.Request<"Requires", NodePairingService>
  | HttpRouter.Request<"Requires", NodeWssHub>
> = Layer.mergeAll(CreatePairingRoute, ExchangePairingRoute, ListNodesRoute, RevokeNodeRoute);
