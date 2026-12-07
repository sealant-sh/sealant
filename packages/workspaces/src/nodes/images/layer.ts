import { execFile, spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { promisify } from "node:util";

import { logFailure } from "@sealant/observability";
import { Duration, Effect, Layer, Option, Schema, Stream } from "effect";

import {
  DEFAULT_IMAGE_STREAM_IDLE_TIMEOUT,
  DEFAULT_IMAGE_STREAM_MAX_DURATION,
  DEFAULT_MAX_CONCURRENT_IMAGE_PULLS,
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

const execFileAsync = promisify(execFile);

const dockerInspectSchema = Schema.Struct({
  id: Schema.NonEmptyString,
  os: Schema.String,
  arch: Schema.String,
  size: Schema.Number,
});
const decodeDockerInspect = Schema.decodeUnknownOption(dockerInspectSchema);

const isMissingDockerImageError = (error: unknown): boolean =>
  error instanceof Error && /no such image|no such object/i.test(error.message);

export interface SpawnedImageSaveProcess {
  readonly stdout: Readable;
  readonly waitExit: () => Promise<{ readonly code: number | null; readonly stderr: string }>;
  readonly kill: () => void;
}

export interface NodeImageSourceOptions {
  readonly maxArchiveBytes?: number;
  readonly maxConcurrentPulls?: number;
  readonly idleTimeout?: Duration.Input;
  readonly maxStreamDuration?: Duration.Input;
  readonly inspectDockerImage?: (digest: string) => Promise<NodeImageManifest | null>;
  readonly spawnDockerSave?: (digest: string) => SpawnedImageSaveProcess;
}

const defaultInspectDockerImage = async (digest: string): Promise<NodeImageManifest | null> => {
  try {
    const { stdout } = await execFileAsync(
      "docker",
      [
        "image",
        "inspect",
        "--format",
        '{"id":{{json .Id}},"os":{{json .Os}},"arch":{{json .Architecture}},"size":{{json .Size}}}',
        "--",
        digest,
      ],
      { maxBuffer: 1024 * 1024, timeout: 15_000 },
    );
    const parsed: unknown = JSON.parse(stdout.trim());
    const decoded = decodeDockerInspect(parsed);
    if (Option.isNone(decoded)) {
      throw new Error("Docker image inspect returned an unexpected JSON shape.");
    }
    return {
      digest,
      mediaType: "application/x-tar",
      os: decoded.value.os || "linux",
      architecture: decoded.value.arch || "unknown",
      sizeBytes: Math.max(0, Math.floor(decoded.value.size)),
    };
  } catch (error) {
    if (isMissingDockerImageError(error)) {
      return null;
    }
    throw error;
  }
};

const defaultSpawnDockerSave = (digest: string): SpawnedImageSaveProcess => {
  const child = spawn("docker", ["image", "save", "--", digest], {
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
  });
  let stderr = "";
  let spawnError: Error | undefined;
  let exitSettled = false;

  // Attach error listeners immediately on child + stdio streams so ENOENT / early destroy can
  // never throw an uncaught EventEmitter 'error' or leave an unhandled Promise rejection.
  child.stdout.on("error", () => {});
  child.stderr.on("error", () => {});
  child.stderr.on("data", (chunk: Buffer | string) => {
    if (stderr.length < 4096) {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    }
  });

  const exitPromise = new Promise<{ readonly code: number | null; readonly stderr: string }>(
    (resolve, reject) => {
      child.once("error", (error) => {
        spawnError = error;
        if (!exitSettled) {
          exitSettled = true;
          reject(error);
        }
      });
      child.once("close", (code) => {
        if (!exitSettled) {
          exitSettled = true;
          resolve({ code, stderr: stderr.trim() });
        }
      });
    },
  );
  // Prevent Node unhandledRejection when a stream is killed before `waitExit()` is awaited.
  exitPromise.catch(() => {});

  return {
    stdout: child.stdout,
    waitExit: () => (spawnError !== undefined ? Promise.reject(spawnError) : exitPromise),
    kill: () => {
      if (!child.killed && child.exitCode === null) {
        child.kill("SIGKILL");
      }
      child.stdout.destroy();
      child.stderr.destroy();
    },
  };
};

const requireStrictDigest = (digest: string): Effect.Effect<string, NodeImageInvalidDigestError> =>
  isStrictSha256Digest(digest)
    ? Effect.succeed(digest)
    : Effect.fail(
        new NodeImageInvalidDigestError({
          digest,
          message: "Image digest must match strict sha256:<64 lowercase hex> format.",
        }),
      );

export const makeWith = (
  options: NodeImageSourceOptions = {},
): Effect.Effect<NodeImageSource["Service"]> =>
  Effect.sync(() => {
    const maxArchiveBytes = options.maxArchiveBytes ?? DEFAULT_MAX_NODE_IMAGE_ARCHIVE_BYTES;
    const maxConcurrentPulls = Math.max(
      1,
      options.maxConcurrentPulls ?? DEFAULT_MAX_CONCURRENT_IMAGE_PULLS,
    );
    const idleTimeoutMs = Duration.toMillis(
      Duration.fromInputUnsafe(options.idleTimeout ?? DEFAULT_IMAGE_STREAM_IDLE_TIMEOUT),
    );
    const maxStreamDuration = Duration.fromInputUnsafe(
      options.maxStreamDuration ?? DEFAULT_IMAGE_STREAM_MAX_DURATION,
    );
    const maxStreamDurationMs = Duration.toMillis(maxStreamDuration);
    const inspectImpl = options.inspectDockerImage ?? defaultInspectDockerImage;
    const spawnImpl = options.spawnDockerSave ?? defaultSpawnDockerSave;
    let activePulls = 0;

    const inspectImage: NodeImageSourceService["inspectImage"] = Effect.fn(
      "sealant.node.inspect_image",
    )(function* (rawDigest) {
      const digest = yield* requireStrictDigest(rawDigest);
      const manifest = yield* Effect.tryPromise({
        try: () => inspectImpl(digest),
        catch: (cause) =>
          new NodeImageStreamError({
            digest,
            message: cause instanceof Error ? cause.message : "Failed to inspect image.",
            cause,
          }),
      });
      if (manifest === null) {
        return yield* new NodeImageNotFoundError({
          digest,
          message: `Image '${digest}' was not found on this host.`,
        });
      }
      return manifest;
    });

    const streamImageArchive: NodeImageSourceService["streamImageArchive"] = Effect.fn(
      "sealant.node.stream_image",
    )(function* (rawDigest) {
      const digest = yield* requireStrictDigest(rawDigest);

      // Acquire concurrency slot BEFORE spawning `inspect` so archive floods cannot fan out
      // unbounded concurrent Docker inspect subprocesses.
      yield* Effect.acquireRelease(
        Effect.suspend(() => {
          if (activePulls >= maxConcurrentPulls) {
            return Effect.fail(
              new NodeImageBusyError({
                message: "Too many concurrent node image pulls in progress; retry shortly.",
                retryAfterSeconds: 5,
              }),
            );
          }
          activePulls += 1;
          return Effect.void;
        }),
        () =>
          Effect.sync(() => {
            activePulls = Math.max(0, activePulls - 1);
          }),
      );

      // Confirm image presence before spawning `docker save` or sending 200 headers.
      yield* inspectImage(digest);

      const proc = yield* Effect.acquireRelease(
        Effect.try({
          try: () => spawnImpl(digest),
          catch: (cause) =>
            new NodeImageStreamError({
              digest,
              message: cause instanceof Error ? cause.message : "Failed to start image export.",
              cause,
            }),
        }),
        (running) => Effect.sync(() => running.kill()),
      );

      const deadlineMs = Date.now() + maxStreamDurationMs;
      let deadlineExceeded = false;

      // Hard wall-clock deadline covering downstream write stalls (even when the HTTP writer stops
      // pulling chunks from `Stream.unfold`): kills the child process once `maxStreamDuration` passes.
      yield* Effect.sleep(maxStreamDuration).pipe(
        Effect.andThen(
          Effect.sync(() => {
            deadlineExceeded = true;
            proc.kill();
          }),
        ),
        logFailure("NodeImageSource: archive stream deadline watchdog failed"),
        Effect.forkScoped,
      );

      let totalBytes = 0;
      const iterator = proc.stdout[Symbol.asyncIterator]();
      const boundedChunks = Stream.unfold(undefined, () => {
        const remainingMs = deadlineMs - Date.now();
        if (deadlineExceeded || remainingMs <= 0) {
          proc.kill();
          return Effect.fail(
            new NodeImageStreamError({
              digest,
              message: "Image archive stream exceeded its maximum duration.",
            }),
          );
        }
        const waitMs = Math.max(1, Math.min(idleTimeoutMs, remainingMs));
        return Effect.tryPromise({
          try: () => iterator.next(),
          catch: (cause) =>
            new NodeImageStreamError({
              digest,
              message:
                cause instanceof Error ? cause.message : "Error reading image archive stream.",
              cause,
            }),
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.millis(waitMs),
            orElse: () => {
              proc.kill();
              return Effect.fail(
                new NodeImageStreamError({
                  digest,
                  message:
                    Date.now() >= deadlineMs
                      ? "Image archive stream exceeded its maximum duration."
                      : "Timed out waiting for next image archive chunk.",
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
                proc.kill();
                return Effect.fail(
                  new NodeImageStreamError({
                    digest,
                    message: "Image archive stream exceeded its maximum duration.",
                  }),
                );
              }
              if (step.done) return Effect.succeed(undefined);
              const raw: unknown = step.value;
              const bytes: Uint8Array =
                raw instanceof Uint8Array
                  ? raw
                  : typeof raw === "string"
                    ? Buffer.from(raw, "utf8")
                    : new Uint8Array(0);
              totalBytes += bytes.byteLength;
              if (totalBytes > maxArchiveBytes) {
                proc.kill();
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

      const verifyExit = Stream.unwrap(
        Effect.suspend(() => {
          if (deadlineExceeded || Date.now() > deadlineMs) {
            proc.kill();
            return Effect.fail(
              new NodeImageStreamError({
                digest,
                message: "Image archive stream exceeded its maximum duration.",
              }),
            );
          }
          const exitWaitMs = Math.max(1, Math.min(idleTimeoutMs, deadlineMs - Date.now()));
          return Effect.tryPromise({
            try: () => proc.waitExit(),
            catch: (cause) =>
              new NodeImageStreamError({
                digest,
                message: cause instanceof Error ? cause.message : "Image export process failed.",
                cause,
              }),
          }).pipe(
            Effect.timeoutOrElse({
              duration: Duration.millis(exitWaitMs),
              orElse: () => {
                proc.kill();
                return Effect.fail(
                  new NodeImageStreamError({
                    digest,
                    message: "Timed out waiting for image export process to exit.",
                  }),
                );
              },
            }),
            Effect.flatMap(({ code, stderr }) =>
              code === 0
                ? Effect.succeed(Stream.empty)
                : Effect.fail(
                    new NodeImageStreamError({
                      digest,
                      message:
                        stderr.length > 0
                          ? `Image export exited with status ${String(code)}: ${stderr}`
                          : `Image export exited with status ${String(code)}.`,
                    }),
                  ),
            ),
          );
        }),
      );

      return Stream.concat(boundedChunks, verifyExit);
    });

    return NodeImageSource.of({
      inspectImage,
      streamImageArchive,
    } satisfies NodeImageSourceService);
  });

export const make: Effect.Effect<NodeImageSource["Service"]> = makeWith();

export const layerFromOptions = (options: NodeImageSourceOptions): Layer.Layer<NodeImageSource> =>
  Layer.effect(NodeImageSource, makeWith(options));

export const layer: Layer.Layer<NodeImageSource> = Layer.effect(NodeImageSource, make);
