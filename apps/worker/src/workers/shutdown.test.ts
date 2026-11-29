import { describe, expect, it } from "vitest";

import { stopConsumersThenRelease } from "./shutdown.js";

const deferred = () => {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** A consumer whose cancel waits for the delivery it is handling, as pg-boss's `offWork` does. */
const draining = (name: string, events: string[]) => {
  const handler = deferred();
  return {
    finish: () => {
      events.push(`${name} handler done`);
      handler.resolve();
    },
    consumer: {
      cancel: async () => {
        events.push(`${name} stops fetching`);
        await handler.promise;
      },
    },
  };
};

describe("stopConsumersThenRelease", () => {
  it("stops every consumer fetching at once, and disposes the Boat runtime only after every handler finished", async () => {
    const events: string[] = [];
    const lifecycle = draining("lifecycle", events);
    const runExec = draining("run-exec", events);
    const build = draining("build", events);

    const stopped = stopConsumersThenRelease(
      [lifecycle.consumer, undefined, runExec.consumer, build.consumer],
      [
        () => {
          events.push("boat disposed");
        },
        () => {
          events.push("jobs closed");
        },
      ],
    );
    // A slow lifecycle stop drains last; the others must not keep fetching meanwhile.
    await Promise.resolve();
    expect(events).toEqual([
      "lifecycle stops fetching",
      "run-exec stops fetching",
      "build stops fetching",
    ]);
    build.finish();
    runExec.finish();
    await new Promise((resolve) => setImmediate(resolve));
    expect(events).not.toContain("boat disposed");
    lifecycle.finish();
    await stopped;

    expect(events.slice(3)).toEqual([
      "build handler done",
      "run-exec handler done",
      "lifecycle handler done",
      "boat disposed",
      "jobs closed",
    ]);
  });

  it("still releases everything when a consumer fails to cancel, then reports the failure", async () => {
    const released: string[] = [];
    const refused = new Error("offWork failed");

    await expect(
      stopConsumersThenRelease(
        [{ cancel: () => Promise.reject(refused) }, { cancel: async () => {} }],
        [
          () => {
            released.push("boat");
          },
          () => {
            released.push("jobs");
          },
        ],
      ),
    ).rejects.toBe(refused);
    expect(released).toEqual(["boat", "jobs"]);
  });
});
