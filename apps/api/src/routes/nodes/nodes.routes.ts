/**
 * Paired compute node pairing exchange route (ADR 0030):
 * - `POST /v1/nodes/pairings/exchange`: single-use code exchange returning the node bearer once.
 *
 * Service-key-protected management routes (`POST /v1/nodes/pairings`, `GET /v1/nodes`,
 * `GET /v1/nodes/:nodeId`, `DELETE /v1/nodes/:nodeId`) live in `nodes.http-api.ts` as part of
 * `ControlPlaneAPI`.
 */
import { NodeHttpServerRequest } from "@effect/platform-node";
import type { ComputeNodeWire } from "@sealant/api-contracts";
import type { ComputeNode } from "@sealant/db";
import {
  NodePairingInvalidError,
  NodePairingService,
  type NodeConnectionSnapshot,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Redacted, Result, Schema } from "effect";
import { HttpRouter, type HttpServerRequest, HttpServerResponse } from "effect/http";

const exchangePairingBodySchema = Schema.Struct({
  code: Schema.NonEmptyString,
  name: Schema.optionalKey(Schema.NonEmptyString),
});

const decodeExchangeBody = Schema.decodeUnknownOption(exchangePairingBodySchema);

/** Strict byte cap for pairing HTTP JSON bodies (including chunked requests without content-length). */
export const MAX_NODE_PAIRING_BODY_BYTES = 4096;

const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

export type BoundedJsonBodyResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: "too-large" | "invalid-json" };

export const readBoundedJsonBody = (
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

export const formatComputeNodeWire = (
  node: ComputeNode,
  live: NodeConnectionSnapshot | undefined,
): ComputeNodeWire => {
  const caps = live?.capabilities ?? node.capabilitiesJson ?? null;
  return {
    id: node.id,
    ownerUserId: node.ownerUserId,
    scope: node.scope,
    organizationId: node.organizationId,
    name: node.name,
    status: node.revokedAt !== null ? "revoked" : live !== undefined ? "online" : node.status,
    connected: live !== undefined,
    capabilities:
      caps === null
        ? null
        : {
            runtimes: [...caps.runtimes],
            os: caps.os,
            arch: caps.arch,
            cpuCount: caps.cpuCount,
            memoryBytes: caps.memoryBytes,
            diskFreeBytes: caps.diskFreeBytes,
            cachedImageDigests: [...caps.cachedImageDigests],
            nodeAgentVersion: caps.nodeAgentVersion,
            ...(caps.memoryAvailableBytes === undefined
              ? {}
              : { memoryAvailableBytes: caps.memoryAvailableBytes }),
            ...(caps.cpuLoad1m === undefined ? {} : { cpuLoad1m: caps.cpuLoad1m }),
            ...(caps.activeWorkspaces === undefined
              ? {}
              : { activeWorkspaces: caps.activeWorkspaces }),
            ...(caps.maxWorkspaces === undefined ? {} : { maxWorkspaces: caps.maxWorkspaces }),
            ...(caps.draining === undefined ? {} : { draining: caps.draining }),
          },
    lastSeenAt: (live?.lastHeartbeatAt ?? node.lastSeenAt)?.toISOString() ?? null,
    revokedAt: node.revokedAt?.toISOString() ?? null,
    createdAt: node.createdAt.toISOString(),
    updatedAt: node.updatedAt.toISOString(),
  };
};

export const NodeExchangeRoute: Layer.Layer<
  never,
  never,
  HttpRouter.HttpRouter | HttpRouter.Request<"Requires", NodePairingService>
> = HttpRouter.add("POST", "/v1/nodes/pairings/exchange", (request) =>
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
        node: formatComputeNodeWire(exchanged.node, undefined),
        tokenId: exchanged.tokenId,
        token: Redacted.value(exchanged.token),
      },
      { status: 201 },
    );
  }),
);
