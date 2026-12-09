import { Effect } from "effect";

/**
 * A client's events (`SealantClient.events()`) as an iterable that counts what it yielded, and
 * answers `readThrough`: the count once a `next()` found no event waiting, so every event the
 * client received before the call has been yielded. A `next()` that finds one waiting returns a
 * settled promise, which wins a race against a settled sentinel; one that has to wait does not.
 *
 * Each iteration reads through an iterator of its own (`source.events()`), all sharing the client's
 * one queue, and ending one (`return()`, as a stream run does when it stops) ends only that one: the
 * client's `return()` ends its iterator for good, so a shared one would leave every later reader of
 * the connection an iterator that is already done. An event received while nobody reads waits in
 * the client's queue for the next reader. The count is shared: while any reader waits, the queue is
 * empty, so every event received so far was yielded to one of them.
 */
export const countedEvents = <A>(source: {
  readonly events: () => AsyncIterator<A>;
}): {
  readonly events: AsyncIterable<A>;
  readonly readThrough: Effect.Effect<bigint>;
} => {
  const idle = Symbol("idle");
  let yielded = 0n;
  /** How many `next()` calls are waiting, having found no event in the queue. */
  let waiting = 0;
  const readers: Array<(count: bigint) => void> = [];
  const counted = (iterator: AsyncIterator<A>): AsyncIterator<A> => ({
    next: () => {
      const pending = iterator.next();
      let waited = false;
      const settled = () => {
        if (waited) waiting -= 1;
      };
      void pending.then((result) => {
        settled();
        if (result.done !== true) yielded += 1n;
        return result;
      }, settled);
      void Promise.race([pending, Promise.resolve(idle)]).then(
        (first) => {
          if (first === idle) {
            waited = true;
            waiting += 1;
            for (const reader of readers.splice(0)) reader(yielded);
          }
          return first;
        },
        () => {},
      );
      return pending;
    },
    return: () => iterator.return?.() ?? Promise.resolve({ done: true, value: undefined }),
  });
  const events: AsyncIterable<A> = {
    [Symbol.asyncIterator]: () => counted(source.events()),
  };
  const readThrough: Effect.Effect<bigint> = Effect.callback<bigint>((resume) => {
    if (waiting > 0) return resume(Effect.succeed(yielded));
    const reader = (count: bigint) => resume(Effect.succeed(count));
    readers.push(reader);
    return Effect.sync(() => {
      const index = readers.indexOf(reader);
      if (index !== -1) readers.splice(index, 1);
    });
  });
  return { events, readThrough };
};
