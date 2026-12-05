import { BoatRunStoreError } from "@sealant/db";
import { Effect } from "effect";
import { describe, expect, it } from "vitest";

import { testControlChannel } from "../control-channel.fixture.js";
import { LaunchRetainedError, type RuntimeLaunchIdentity } from "../launch-retention.js";
import { fakeAdapterServices, readyReceipt, sampleLaunch } from "./adapter.fixture.js";
import { BoatRuntimeAdapter } from "./adapter.js";

const SANDBOX = "bx_23456789";

/** An owner's call that never answers on its own: it starts, and ends only when interrupted. */
const hanging = () => {
  const started = Promise.withResolvers<void>();
  const state = { interrupted: false };
  const effect = Effect.sync(() => started.resolve()).pipe(
    Effect.andThen(Effect.never),
    Effect.onInterrupt(() =>
      Effect.sync(() => {
        state.interrupted = true;
      }),
    ),
  );
  return { started: started.promise, state, effect };
};

describe("a Boat launch its caller gives up", () => {
  it("stops preparing the VM, reports nothing started and pushes nothing to its agent", async () => {
    const prepare = hanging();
    let pushed = 0;
    const reported: RuntimeLaunchIdentity[] = [];
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      resourceGateway: false,
      run: Effect.runPromiseWith(
        fakeAdapterServices({
          prepare: () => prepare.effect,
          readiness: () =>
            Effect.sync(() => {
              pushed += 1;
              return readyReceipt;
            }),
        }),
      ),
    });
    const controller = new AbortController();
    const launching = adapter.launch(sampleLaunch(), {
      signal: controller.signal,
      onStarted: async (identity) => {
        reported.push(identity);
      },
    });
    await prepare.started;
    controller.abort();

    // No VM on record yet: what preparation left is the run's ledger, which the VM sweep resolves.
    await expect(launching).rejects.toMatchObject({ code: "launch-held" });
    expect(prepare.state.interrupted).toBe(true);
    expect(reported).toEqual([]);
    expect(pushed).toBe(0);
  });

  it("stops waiting for readiness, asks for no control and keeps the VM it started", async () => {
    const readiness = hanging();
    let controlAsked = 0;
    const reported: RuntimeLaunchIdentity[] = [];
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      resourceGateway: false,
      run: Effect.runPromiseWith(
        fakeAdapterServices({
          readiness: () => readiness.effect,
          control: {
            control: () =>
              Effect.sync(() => {
                controlAsked += 1;
                throw new Error("control must not be asked for a launch given up");
              }),
          },
        }),
      ),
    });
    const controller = new AbortController();
    const launching = adapter.launch(sampleLaunch(), {
      signal: controller.signal,
      onStarted: async (identity) => {
        reported.push(identity);
      },
    });
    await readiness.started;
    controller.abort();

    // The VM exists and was reported: the launch fails as retained, for the shared stop to drain
    // and remove, never as nothing created.
    const failure = await launching.then(
      () => undefined,
      (error: unknown) => error,
    );
    expect(failure).toBeInstanceOf(LaunchRetainedError);
    expect(failure).toMatchObject({ identity: { adapter: "boat", resourceId: SANDBOX } });
    expect(reported).toEqual([expect.objectContaining({ resourceId: SANDBOX })]);
    expect(readiness.state.interrupted).toBe(true);
    expect(controlAsked).toBe(0);
  });
});

describe("Boat inspect", () => {
  it("answers running for a read that failed, and says so", async () => {
    const logged: string[] = [];
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(
        fakeAdapterServices({
          logged,
          runs: { getBySandbox: () => Effect.fail(new BoatRunStoreError("unavailable")) },
        }),
      ),
    });

    expect(await adapter.inspect({ resourceId: SANDBOX })).toEqual({ state: "running" });
    expect(logged).toEqual([expect.stringMatching(new RegExp(`^Warn .*${SANDBOX}.*running`))]);
  });

  it("throws a defect after logging it, instead of answering running", async () => {
    const logged: string[] = [];
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(
        fakeAdapterServices({
          logged,
          runs: { getBySandbox: () => Effect.die(new Error("a broken read")) },
        }),
      ),
    });

    await expect(adapter.inspect({ resourceId: SANDBOX })).rejects.toThrow("a broken read");
    expect(logged).toEqual([expect.stringMatching(new RegExp(`^Error .*${SANDBOX}`))]);
  });

  it("lets an interruption through unanswered", async () => {
    const logged: string[] = [];
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(
        fakeAdapterServices({ logged, runs: { getBySandbox: () => Effect.interrupt } }),
      ),
    });

    await expect(adapter.inspect({ resourceId: SANDBOX })).rejects.toBeDefined();
    expect(logged).toEqual([]);
  });
});
