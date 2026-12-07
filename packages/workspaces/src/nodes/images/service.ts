import { Context, Duration, type Effect, Schema, type Scope, type Stream } from "effect";

/** Strict immutable SHA-256 OCI/Docker digest pattern (zero path traversal or flag injection). */
export const STRICT_SHA256_DIGEST_RE = /^sha256:[a-f0-9]{64}$/;

export const isStrictSha256Digest = (value: string): boolean => STRICT_SHA256_DIGEST_RE.test(value);

/** Default upper bound on any single streamed OCI image archive (16 GiB). */
export const DEFAULT_MAX_NODE_IMAGE_ARCHIVE_BYTES = 16 * 1024 * 1024 * 1024;

/** Default cap on concurrent `docker image save` streams per API process. */
export const DEFAULT_MAX_CONCURRENT_IMAGE_PULLS = 2;

/** Default max idle gap between streamed chunks before aborting a stalled save. */
export const DEFAULT_IMAGE_STREAM_IDLE_TIMEOUT = Duration.seconds(60);

/** Hard wall-clock deadline for an entire image archive stream (including downstream backpressure). */
export const DEFAULT_IMAGE_STREAM_MAX_DURATION = Duration.minutes(15);

export interface NodeImageManifest {
  readonly digest: string;
  readonly mediaType: "application/x-tar";
  readonly os: string;
  readonly architecture: string;
  readonly sizeBytes: number;
}

export class NodeImageInvalidDigestError extends Schema.TaggedError<NodeImageInvalidDigestError>()(
  "NodeImageInvalidDigestError",
  {
    digest: Schema.String,
    message: Schema.String,
  },
) {}

export class NodeImageNotFoundError extends Schema.TaggedError<NodeImageNotFoundError>()(
  "NodeImageNotFoundError",
  {
    digest: Schema.String,
    message: Schema.String,
  },
) {}

export class NodeImageBusyError extends Schema.TaggedError<NodeImageBusyError>()(
  "NodeImageBusyError",
  {
    message: Schema.String,
    retryAfterSeconds: Schema.Int,
  },
) {}

export class NodeImageStreamError extends Schema.TaggedError<NodeImageStreamError>()(
  "NodeImageStreamError",
  {
    digest: Schema.String,
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

export type NodeImageError =
  | NodeImageInvalidDigestError
  | NodeImageNotFoundError
  | NodeImageBusyError
  | NodeImageStreamError;

export interface NodeImageSourceService {
  /** Inspects an immutable `sha256:<64 hex>` image stored on this control-plane host. */
  readonly inspectImage: (
    digest: string,
  ) => Effect.Effect<
    NodeImageManifest,
    NodeImageInvalidDigestError | NodeImageNotFoundError | NodeImageStreamError
  >;
  /**
   * Opens a bounded, read-only OCI/Docker archive stream (`docker image save -- <digest>`) scoped
   * to the caller's request. Kills the underlying process immediately when the scope closes.
   */
  readonly streamImageArchive: (
    digest: string,
  ) => Effect.Effect<Stream.Stream<Uint8Array, NodeImageStreamError>, NodeImageError, Scope.Scope>;
}

export class NodeImageSource extends Context.Service<NodeImageSource, NodeImageSourceService>()(
  "@sealant/workspaces/nodes/images/NodeImageSource",
) {}
