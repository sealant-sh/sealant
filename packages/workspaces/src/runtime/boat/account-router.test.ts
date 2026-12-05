import { Effect, Redacted, Tracer } from "effect";
import { describe, expect, it } from "vitest";

import { testControlChannel } from "../control-channel.fixture.js";
import { daemonSentryConfigFromEnv } from "../daemon-telemetry.js";
import {
  BoatAccountRouterAdapter,
  type BoatAccountStack,
  type BoatAccountStacks,
} from "./account-router.js";
import { fakeAdapterServices, readyReceipt, sampleLaunch } from "./adapter.fixture.js";
import { BoatRuntimeAdapter } from "./adapter.js";

const DSN = "https://k3y@sentry.example.com/10";

const stubStacks = (adapter: BoatRuntimeAdapter): BoatAccountStacks => {
  const stack: BoatAccountStack = {
    accountId: null,
    deploymentId: "dep_1",
    adapter,
    control: undefined,
    catalog: async () => undefined,
  };
  return {
    // Resolves asynchronously on a later tick: callingFiberTraceCarrier() is undefined after this await.
    launching: async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      return stack;
    },
    ofRun: async () => stack,
    ofSandbox: async () => stack,
    ofDeployment: async () => stack,
    fallback: stack,
  };
};

const makeAdapterServices = (onBootEnv: (bootEnv: Readonly<Record<string, string>>) => void) =>
  fakeAdapterServices({
    readiness: (_target, material) => {
      onBootEnv(Redacted.value(material).bootEnv);
      return Effect.succeed(readyReceipt);
    },
  });

describe("Boat daemon telemetry propagation", () => {
  const daemonTelemetry = daemonSentryConfigFromEnv({
    SEALANTD_SENTRY_DSN: DSN,
    SEALANTD_SENTRY_ENVIRONMENT: "check-vm",
    SEALANTD_SENTRY_RELEASE: "sealantd@0.21.0-next.233",
  });

  it("captures the launching fiber trace and daemon Sentry config before BoatAccountRouterAdapter awaits account lookup", async () => {
    let pushedBootEnv: Readonly<Record<string, string>> | undefined;
    const services = makeAdapterServices((bootEnv) => {
      pushedBootEnv = bootEnv;
    });
    // Only the router receives `daemonTelemetry`, and `stacks.launching` awaits before delegating:
    // `bootEnv` receives the trace and Sentry config only if the router captured both synchronously.
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(services),
      resourceGateway: false,
    });
    const router = new BoatAccountRouterAdapter({
      stacks: stubStacks(adapter),
      resourceGateway: false,
      ...(daemonTelemetry === undefined ? {} : { daemonTelemetry }),
    });

    const exporting = Effect.map(Effect.tracer, (tracer) => Tracer.make({ ...tracer }));
    const span = await Effect.runPromise(
      Effect.flatMap(exporting, (tracer) =>
        Effect.gen(function* () {
          const current = yield* Effect.currentSpan;
          yield* Effect.promise(() => router.launch(sampleLaunch()));
          return current;
        }).pipe(Effect.withSpan("sealant.workspace.launch"), Effect.withTracer(tracer)),
      ),
    );

    expect(pushedBootEnv).toMatchObject({
      SEALANT_TRACEPARENT: `00-${span.traceId}-${span.spanId}-01`,
      SEALANT_SENTRY_DSN: DSN,
      SEALANT_SENTRY_ENVIRONMENT: "check-vm",
      SEALANT_SENTRY_RELEASE: "sealantd@0.21.0-next.233",
    });
  });

  it("writes SEALANT_TRACEPARENT and SEALANT_SENTRY_* into Boat bootEnv when BoatRuntimeAdapter is called directly", async () => {
    let pushedBootEnv: Readonly<Record<string, string>> | undefined;
    const services = makeAdapterServices((bootEnv) => {
      pushedBootEnv = bootEnv;
    });
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(services),
      resourceGateway: false,
      ...(daemonTelemetry === undefined ? {} : { daemonTelemetry }),
    });

    const exporting = Effect.map(Effect.tracer, (tracer) => Tracer.make({ ...tracer }));
    const span = await Effect.runPromise(
      Effect.flatMap(exporting, (tracer) =>
        Effect.gen(function* () {
          const current = yield* Effect.currentSpan;
          yield* Effect.promise(() => adapter.launch(sampleLaunch()));
          return current;
        }).pipe(Effect.withSpan("sealant.workspace.launch"), Effect.withTracer(tracer)),
      ),
    );

    expect(pushedBootEnv).toMatchObject({
      SEALANT_TRACEPARENT: `00-${span.traceId}-${span.spanId}-01`,
      SEALANT_SENTRY_DSN: DSN,
      SEALANT_SENTRY_ENVIRONMENT: "check-vm",
      SEALANT_SENTRY_RELEASE: "sealantd@0.21.0-next.233",
    });
  });

  it("omits SEALANT_TRACEPARENT and SEALANT_SENTRY_* from Boat bootEnv when telemetry is unconfigured", async () => {
    let pushedBootEnv: Readonly<Record<string, string>> | undefined;
    const services = makeAdapterServices((bootEnv) => {
      pushedBootEnv = bootEnv;
    });
    const adapter = new BoatRuntimeAdapter({
      control: testControlChannel,
      deploymentId: "dep_1",
      run: Effect.runPromiseWith(services),
      resourceGateway: false,
    });
    const router = new BoatAccountRouterAdapter({
      stacks: stubStacks(adapter),
      resourceGateway: false,
    });

    await router.launch(sampleLaunch());

    expect(pushedBootEnv).toBeDefined();
    expect(pushedBootEnv).not.toHaveProperty("SEALANT_TRACEPARENT");
    expect(pushedBootEnv).not.toHaveProperty("SEALANT_SENTRY_DSN");
    expect(pushedBootEnv).not.toHaveProperty("SEALANT_SENTRY_ENVIRONMENT");
    expect(pushedBootEnv).not.toHaveProperty("SEALANT_SENTRY_RELEASE");
  });
});
