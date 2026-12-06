import { Context, Effect, Stream } from "effect";
import { describe, expect, it } from "vitest";

import { resolveInternalConfig } from "../internal/config.js";
import { iterateOn, makeSdkRuntime } from "./runtime.js";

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

describe("a stream iterator's return", () => {
  it("ends a pull still waiting on the runtime, and every pull after it", async () => {
    let release: (context: Context.Context<never>) => void = () => undefined;
    const building = new Promise<Context.Context<never>>((resolve) => (release = resolve));
    const iterator = iterateOn(() => building, Stream.make(1, 2, 3))[Symbol.asyncIterator]();
    // The first pull waits on the runtime, then the caller breaks out of its loop.
    const pending = iterator.next();
    expect(await iterator.return?.()).toEqual({ done: true, value: undefined });
    release(Context.empty());
    expect(await pending).toEqual({ done: true, value: undefined });
    expect(await iterator.next()).toEqual({ done: true, value: undefined });
  });
});
