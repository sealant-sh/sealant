import { Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { resolveInternalConfig } from "../internal/config.js";
import { makeSdkRuntime } from "./runtime.js";

const config = resolveInternalConfig({
  baseUrl: "http://127.0.0.1:1",
  apiKey: "test-key",
  fetch: () => Promise.reject(new Error("no network in this test")),
});

describe("the SDK runtime's dispose", () => {
  it("ends a stream whose pull is still waiting, and interrupts what the stream holds", async () => {
    const runtime = makeSdkRuntime(config);
    let released = false;
    const stream = Stream.fromEffect(Effect.succeed(1)).pipe(
      Stream.concat(Stream.never),
      Stream.ensuring(Effect.sync(() => (released = true))),
    );
    const iterator = runtime.iterate(stream)[Symbol.asyncIterator]();
    expect(await iterator.next()).toEqual({ done: false, value: 1 });
    // The next pull waits on a stream that never ends.
    const pending = iterator.next();
    await runtime.dispose();
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(released).toBe(true);
  });

  it("ends at once a stream first pulled after dispose", async () => {
    const runtime = makeSdkRuntime(config);
    const iterable = runtime.iterate(Stream.never);
    await runtime.dispose();
    expect(await iterable[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
  });
});
