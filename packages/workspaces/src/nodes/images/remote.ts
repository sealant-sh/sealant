/**
 * Remote `NodeImageSource` client: proxies authenticated read-only `inspectImage` and
 * `streamImageArchive` requests from the API process (which has no Docker CLI/socket in shipped
 * Compose deployments) to the worker's internal image server over `x-sealant-internal-token`.
 */
import { logFailure } from "@sealant/observability";
import { Duration, Effect, Layer, Option, Redacted, Schema, Stream } from "effect";

import {
  DEFAULT_IMAGE_STREAM_IDLE_TIMEOUT,
  DEFAULT_IMAGE_STREAM_MAX_DURATION,
  DEFAULT_MAX_NODE_IMAGE_ARCHIVE_BYTES,
  isStrictSha256Digest,
  NodeImageBusyError,
  NodeImageInvalidDigestError,
  NodeImageNotFoundError,
  NodeImageSource,
  NodeImageStreamError,
  type NodeImageManifest,
  type NodeImageSourceService,
} from "./service.js";

export const INTERNAL_NODE_BRIDGE_HEADER = "x-sealant-internal-token";

const manifestWireSchema = Schema.Struct({
  digest: Schema.NonEmptyString,
  mediaType: Schema.Literal("application/x-tar"),
  os: Schema.NonEmptyString,
  architecture: Schema.NonEmptyString,
  sizeBytes: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});
const decodeManifest = Schema.decodeUnknownOption(manifestWireSchema);

export interface RemoteNodeImageSourceOptions {
  readonly baseUrl: string;
  readonly internalToken: Redacted.Redacted;
  readonly maxArchiveBytes?: number;
  readonly idleTimeout?: Duration.Input;
  readonly maxStreamDuration?: Duration.Input;
}

const requireStrictDigest = (digest: string): Effect.Effect<string, NodeImageInvalidDigestError> =>
  isStrictSha256Digest(digest)
    ? Effect.succeed(digest)
    : Effect.fail(
        new NodeImageInvalidDigestError({
          digest,
          message: "Image digest must match strict sha256:<64 lowercase hex> format.",
        }),
      );

const parseRetryAfterSeconds = (header: string | null): number => {
  const parsed = Number(header);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : 5;
};

export const make = (
  options: RemoteNodeImageSourceOptions,
): Effect.Effect<NodeImageSource["Service"]> =>
  Effect.sync(() => {
    const base = options.baseUrl.replace(/\/+$/, "");
    const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_NODE_IMAGE_ARCHIVE_BYTES;
    const idleTimeoutMs = Duration.toMillis(
      Duration.fromInputUnsafe(options.idleTimeout ?? DEFAULT_IMAGE_STREAM_IDLE_TIMEOUT),
    );
    const maxStreamDuration = Duration.fromInputUnsafe(
      options.maxStreamDuration ?? DEFAULT_IMAGE_STREAM_MAX_DURATION,
    );
    const maxStreamDurationMs = Duration.toMillis(maxStreamDuration);
    const authHeaders = (): Record<string, string> => ({
      [INTERNAL_NODE_BRIDGE_HEADER]: Redacted.value(options.internalToken),
    });

    const inspectImage: NodeImageSourceService["inspectImage"] = Effect.fn(
      "sealant.node.inspect_remote_image",
    )(function* (rawDigest) {
      const digest = yield* requireStrictDigest(rawDigest);
      const response = yield* Effect.tryPromise({
        try: (signal) =>
          fetch(`${base}/internal/nodes/images/${encodeURIComponent(digest)}/manifest`, {
            method: "GET",
            headers: authHeaders(),
            redirect: "error",
            signal,
          }),
        catch: (cause) =>
          new NodeImageStreamError({
            digest,
            message:
              cause instanceof Error ? cause.message : "Failed to reach worker image server.",
            cause,
          }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(20),
          orElse: () =>
            Effect.fail(
              new NodeImageStreamError({
                digest,
                message: "Timed out reaching worker image server for manifest.",
              }),
            ),
        }),
      );

      if (response.status === 404) {
        return yield* new NodeImageNotFoundError({
          digest,
          message: `Image '${digest}' was not found on the worker.`,
        });
      }
      if (response.status === 400) {
        return yield* new NodeImageInvalidDigestError({
          digest,
          message: "Worker refused invalid image digest.",
        });
      }
      if (!response.ok) {
        return yield* new NodeImageStreamError({
          digest,
          message: `Worker image server answered HTTP ${String(response.status)} for manifest.`,
        });
      }

      const json = yield* Effect.tryPromise({
        try: () => response.json(),
        catch: (cause) =>
          new NodeImageStreamError({
            digest,
            message: "Worker image server returned unreadable JSON manifest.",
            cause,
          }),
      });
      const decoded = decodeManifest(json);
      if (Option.isNone(decoded)) {
        return yield* new NodeImageStreamError({
          digest,
          message: "Worker image server returned a malformed manifest payload.",
        });
      }
      return decoded.value satisfies NodeImageManifest;
    });

    const streamImageArchive: NodeImageSourceService["streamImageArchive"] = Effect.fn(
      "sealant.node.stream_remote_image",
    )(function* (rawDigest) {
      const digest = yield* requireStrictDigest(rawDigest);
      const controller = yield* Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        (abort) => Effect.sync(() => abort.abort()),
      );

      const response = yield* Effect.tryPromise({
        try: () =>
          fetch(`${base}/internal/nodes/images/${encodeURIComponent(digest)}/archive`, {
            method: "GET",
            headers: authHeaders(),
            redirect: "error",
            signal: controller.signal,
          }),
        catch: (cause) =>
          new NodeImageStreamError({
            digest,
            message:
              cause instanceof Error ? cause.message : "Failed to reach worker image server.",
            cause,
          }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(30),
          orElse: () => {
            controller.abort();
            return Effect.fail(
              new NodeImageStreamError({
                digest,
                message: "Timed out opening worker image archive stream.",
              }),
            );
          },
        }),
      );

      if (response.status === 404) {
        return yield* new NodeImageNotFoundError({
          digest,
          message: `Image '${digest}' was not found on the worker.`,
        });
      }
      if (response.status === 400) {
        return yield* new NodeImageInvalidDigestError({
          digest,
          message: "Worker refused invalid image digest.",
        });
      }
      if (response.status === 503) {
        return yield* new NodeImageBusyError({
          message: "Worker image export concurrency limit reached; retry shortly.",
          retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after")),
        });
      }
      if (!response.ok || response.body === null) {
        return yield* new NodeImageStreamError({
          digest,
          message: `Worker image server answered HTTP ${String(response.status)} for archive.`,
        });
      }

      const deadlineMs = Date.now() + maxStreamDurationMs;
      let deadlineExceeded = false;
      yield* Effect.sleep(maxStreamDuration).pipe(
        Effect.andThen(
          Effect.sync(() => {
            deadlineExceeded = true;
            controller.abort();
          }),
        ),
        logFailure("RemoteNodeImageSource: archive stream deadline watchdog failed"),
        Effect.forkScoped,
      );

      const reader = response.body.getReader();
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => reader.cancel().catch(() => {})).pipe(Effect.ignore),
      );

      let totalBytes = 0;
      return Stream.unfold(undefined, () => {
        const remainingMs = deadlineMs - Date.now();
        if (deadlineExceeded || remainingMs <= 0) {
          controller.abort();
          return Effect.fail(
            new NodeImageStreamError({
              digest,
              message: "Image archive stream exceeded its maximum duration.",
            }),
          );
        }
        const waitMs = Math.max(1, Math.min(idleTimeoutMs, remainingMs));
        return Effect.tryPromise({
          try: () => reader.read(),
          catch: (cause) =>
            new NodeImageStreamError({
              digest,
              message:
                cause instanceof Error ? cause.message : "Error reading remote image stream.",
              cause,
            }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(waitMs),
            orElse: () => {
              controller.abort();
              return Effect.fail(
                new NodeImageStreamError({
                  digest,
                  message:
                    Date.now() >= deadlineMs
                      ? "Image archive stream exceeded its maximum duration."
                      : "Timed out waiting for next remote image archive chunk.",
                }),
              );
            },
          }),
          Effect.flatMap(
            (
              step,
            ): Effect.Effect<
              readonly [Uint8Array, undefined] | undefined,
              NodeImageStreamError
            > => {
              if (deadlineExceeded || Date.now() > deadlineMs) {
                controller.abort();
                return Effect.fail(
                  new NodeImageStreamError({
                    digest,
                    message: "Image archive stream exceeded its maximum duration.",
                  }),
                );
              }
              if (step.done) return Effect.succeed(undefined);
              const bytes = step.value;
              totalBytes += bytes.byteLength;
              if (totalBytes > maxArchiveBytes) {
                controller.abort();
                return Effect.fail(
                  new NodeImageStreamError({
                    digest,
                    message: `Image archive exceeded the ${maxArchiveBytes}-byte streaming limit.`,
                  }),
                );
              }
              return Effect.succeed([bytes, undefined] as const);
            },
          ),
        );
      });
    });

    return NodeImageSource.of({
      inspectImage,
      streamImageArchive,
    } satisfies NodeImageSourceService);
  });

export const layer = (options: RemoteNodeImageSourceOptions): Layer.Layer<NodeImageSource> =>
  Layer.effect(NodeImageSource, make(options));
