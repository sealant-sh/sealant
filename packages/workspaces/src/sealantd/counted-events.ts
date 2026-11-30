import { Effect } from "effect";

/**
 * A client's events (`SealantClient.events()`) as one shared iterable that counts what it yielded,
 * and answers `readThrough`: the count once a `next()` found no event waiting, so every event the
 * client received before the call has been yielded. A `next()` that finds one waiting returns a settled
 * promise, which wins a race against a settled sentinel; one that has to wait does not.
 */
export const countedEvents = <A>(source: {
  readonly events: () => AsyncIterator<A>;
}): {
  readonly events: AsyncIterable<A>;
  readonly readThrough: Effect.Effect<bigint>;
} => {
  const iterator = source.events();
  const idle = Symbol("idle");
  let yielded = 0n;
  let waiting = false;
  const readers: Array<(count: bigint) => void> = [];
  const next = (): Promise<IteratorResult<A>> => {
    const pending = iterator.next();
    void pending.then(
      (result) => {
        waiting = false;
        if (result.done !== true) yielded += 1n;
        return result;
      },
      () => {
        waiting = false;
      },
    );
    void Promise.race([pending, Promise.resolve(idle)]).then(
      (first) => {
        if (first === idle) {
          waiting = true;
          for (const reader of readers.splice(0)) reader(yielded);
        }
        return first;
      },
      () => {},
    );
    return pending;
  };
  const events: AsyncIterable<A> = {
    [Symbol.asyncIterator]: () => ({
      next,
      return: () => iterator.return?.() ?? Promise.resolve({ done: true, value: undefined }),
    }),
  };
  const readThrough: Effect.Effect<bigint> = Effect.callback<bigint>((resume) => {
    if (waiting) return resume(Effect.succeed(yielded));
    const reader = (count: bigint) => resume(Effect.succeed(count));
    readers.push(reader);
    return Effect.sync(() => {
      const index = readers.indexOf(reader);
      if (index !== -1) readers.splice(index, 1);
    });
  });
  return { events, readThrough };
};
