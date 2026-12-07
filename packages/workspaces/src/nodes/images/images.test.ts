/**
 * Unit tests for `NodeImageSource`: strict sha256 digest validation, missing image handling,
 * concurrency cap (503 / `NodeImageBusyError`), max archive byte cap with child kill, idle
 * timeout with child kill, and non-zero exit rejection.
 */
import { PassThrough, Readable } from "node:stream";

import { describe, expect, it } from "@effect/vitest";
import { Duration, Effect, Result, Stream } from "effect";

import * as NodeImageSourceLayer from "./layer.js";
import {
  isStrictSha256Digest,
  NodeImageBusyError,
  NodeImageInvalidDigestError,
  NodeImageNotFoundError,
  NodeImageSource,
  NodeImageStreamError,
} from "./service.js";

const VALID_DIGEST = `sha256:${"a".repeat(64)}`;

describe("NodeImageSource", () => {
  it("validates strict sha256 digests and rejects traversal, flags, uppercase, and tags", () => {
    expect(isStrictSha256Digest(VALID_DIGEST)).toBe(true);
    expect(isStrictSha256Digest(`sha256:${"A".repeat(64)}`)).toBe(false);
    expect(isStrictSha256Digest(`sha256:${"a".repeat(63)}`)).toBe(false);
    expect(isStrictSha256Digest("../etc/passwd")).toBe(false);
    expect(isStrictSha256Digest("--help")).toBe(false);
    expect(isStrictSha256Digest("alpine:latest")).toBe(false);
  });

  it.live("rejects invalid digests before invoking docker inspect or save", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let inspectCalls = 0;
        let saveCalls = 0;
        const source = yield* NodeImageSourceLayer.makeWith({
          inspectDockerImage: async () => {
            inspectCalls += 1;
            return null;
          },
          spawnDockerSave: () => {
            saveCalls += 1;
            throw new Error("should not spawn");
          },
        });

        const inspectRes = yield* Effect.result(source.inspectImage("--format={{.}}"));
        expect(Result.isFailure(inspectRes)).toBe(true);
        if (Result.isFailure(inspectRes)) {
          expect(inspectRes.failure).toBeInstanceOf(NodeImageInvalidDigestError);
        }

        const streamRes = yield* Effect.result(source.streamImageArchive("../bad"));
        expect(Result.isFailure(streamRes)).toBe(true);
        if (Result.isFailure(streamRes)) {
          expect(streamRes.failure).toBeInstanceOf(NodeImageInvalidDigestError);
        }

        expect(inspectCalls).toBe(0);
        expect(saveCalls).toBe(0);
      }),
    ),
  );

  it.live("returns NodeImageNotFoundError when local Docker does not hold the image", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const source = yield* NodeImageSourceLayer.makeWith({
          inspectDockerImage: async () => null,
        });
        const res = yield* Effect.result(source.inspectImage(VALID_DIGEST));
        expect(Result.isFailure(res)).toBe(true);
        if (Result.isFailure(res)) {
          expect(res.failure).toBeInstanceOf(NodeImageNotFoundError);
        }
      }),
    ),
  );

  it.live(
    "enforces concurrency cap BEFORE inspectDockerImage and releases slot on scope close",
    () =>
      Effect.gen(function* () {
        let killedCount = 0;
        let inspectCount = 0;
        const layer = NodeImageSourceLayer.layerFromOptions({
          maxConcurrentPulls: 1,
          inspectDockerImage: async (digest) => {
            inspectCount += 1;
            return {
              digest,
              mediaType: "application/x-tar",
              os: "linux",
              architecture: "amd64",
              sizeBytes: 100,
            };
          },
          spawnDockerSave: () => {
            const stdout = new PassThrough();
            return {
              stdout,
              waitExit: () => Promise.resolve({ code: 0, stderr: "" }),
              kill: () => {
                killedCount += 1;
                stdout.destroy();
              },
            };
          },
        });

        yield* Effect.gen(function* () {
          const source = yield* NodeImageSource;

          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* source.streamImageArchive(VALID_DIGEST);
              expect(inspectCount).toBe(1);

              // Second concurrent pull exceeds maxConcurrentPulls=1 -> NodeImageBusyError BEFORE inspect.
              const busy = yield* Effect.result(source.streamImageArchive(VALID_DIGEST));
              expect(Result.isFailure(busy)).toBe(true);
              if (Result.isFailure(busy)) {
                expect(busy.failure).toBeInstanceOf(NodeImageBusyError);
                if (busy.failure instanceof NodeImageBusyError) {
                  expect(busy.failure.retryAfterSeconds).toBeGreaterThan(0);
                }
              }
              expect(inspectCount).toBe(1);
            }),
          );

          // First scope closed -> child killed and slot released.
          expect(killedCount).toBe(1);
          yield* Effect.scoped(source.streamImageArchive(VALID_DIGEST));
          expect(killedCount).toBe(2);
          expect(inspectCount).toBe(2);
        }).pipe(Effect.provide(layer));
      }),
  );

  it.live("aborts and kills child process when archive exceeds maxArchiveBytes", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let killed = false;
        const source = yield* NodeImageSourceLayer.makeWith({
          maxArchiveBytes: 10,
          inspectDockerImage: async (digest) => ({
            digest,
            mediaType: "application/x-tar",
            os: "linux",
            architecture: "amd64",
            sizeBytes: 32,
          }),
          spawnDockerSave: () => ({
            stdout: Readable.from([new Uint8Array(6), new Uint8Array(6)]),
            waitExit: () => Promise.resolve({ code: 0, stderr: "" }),
            kill: () => {
              killed = true;
            },
          }),
        });

        const stream = yield* source.streamImageArchive(VALID_DIGEST);
        const collected = yield* Effect.result(Stream.runCollect(stream));
        expect(Result.isFailure(collected)).toBe(true);
        if (Result.isFailure(collected)) {
          expect(collected.failure).toBeInstanceOf(NodeImageStreamError);
        }
        expect(killed).toBe(true);
      }),
    ),
  );

  it.live("aborts and kills child process when archive stream stalls past idleTimeout", () =>
    Effect.scoped(
      Effect.gen(function* () {
        let killed = false;
        const stdout = new PassThrough();
        const source = yield* NodeImageSourceLayer.makeWith({
          idleTimeout: Duration.millis(40),
          inspectDockerImage: async (digest) => ({
            digest,
            mediaType: "application/x-tar",
            os: "linux",
            architecture: "amd64",
            sizeBytes: 100,
          }),
          spawnDockerSave: () => ({
            stdout,
            waitExit: () => new Promise(() => {}),
            kill: () => {
              killed = true;
              stdout.destroy();
            },
          }),
        });

        const stream = yield* source.streamImageArchive(VALID_DIGEST);
        const collected = yield* Effect.result(Stream.runCollect(stream));
        expect(Result.isFailure(collected)).toBe(true);
        if (Result.isFailure(collected)) {
          expect(collected.failure).toBeInstanceOf(NodeImageStreamError);
          expect(collected.failure.message).toContain("Timed out");
        }
        expect(killed).toBe(true);
      }),
    ),
  );

  it.live("streams archive bytes and fails if docker save exits non-zero", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const okSource = yield* NodeImageSourceLayer.makeWith({
          inspectDockerImage: async (digest) => ({
            digest,
            mediaType: "application/x-tar",
            os: "linux",
            architecture: "amd64",
            sizeBytes: 5,
          }),
          spawnDockerSave: () => ({
            stdout: Readable.from([new Uint8Array([1, 2]), new Uint8Array([3, 4, 5])]),
            waitExit: () => Promise.resolve({ code: 0, stderr: "" }),
            kill: () => {},
          }),
        });
        const okStream = yield* okSource.streamImageArchive(VALID_DIGEST);
        const chunks = yield* Stream.runCollect(okStream);
        expect(chunks.flatMap((c) => [...c])).toEqual([1, 2, 3, 4, 5]);

        const failSource = yield* NodeImageSourceLayer.makeWith({
          inspectDockerImage: async (digest) => ({
            digest,
            mediaType: "application/x-tar",
            os: "linux",
            architecture: "amd64",
            sizeBytes: 5,
          }),
          spawnDockerSave: () => ({
            stdout: Readable.from([new Uint8Array([1, 2])]),
            waitExit: () => Promise.resolve({ code: 1, stderr: "unexpected EOF" }),
            kill: () => {},
          }),
        });
        const failStream = yield* failSource.streamImageArchive(VALID_DIGEST);
        const failed = yield* Effect.result(Stream.runCollect(failStream));
        expect(Result.isFailure(failed)).toBe(true);
        if (Result.isFailure(failed)) {
          expect(failed.failure).toBeInstanceOf(NodeImageStreamError);
          expect(failed.failure.message).toContain("unexpected EOF");
        }
      }),
    ),
  );

  it.live(
    "enforces hard maxStreamDuration watchdog and kills child even if downstream never pulls",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          let killed = false;
          const stdout = new PassThrough();
          const source = yield* NodeImageSourceLayer.makeWith({
            idleTimeout: Duration.seconds(10),
            maxStreamDuration: Duration.millis(50),
            inspectDockerImage: async (digest) => ({
              digest,
              mediaType: "application/x-tar",
              os: "linux",
              architecture: "amd64",
              sizeBytes: 100,
            }),
            spawnDockerSave: () => ({
              stdout,
              waitExit: () => new Promise(() => {}),
              kill: () => {
                killed = true;
                stdout.destroy();
              },
            }),
          });

          // Open the archive stream without pulling from it (simulates stalled downstream TCP write).
          yield* source.streamImageArchive(VALID_DIGEST);
          expect(killed).toBe(false);
          yield* Effect.sleep(Duration.millis(120));
          expect(killed).toBe(true);
        }),
      ),
  );
});
