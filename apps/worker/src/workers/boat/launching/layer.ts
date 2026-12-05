import { BoatInstallRepo, NativePublicationConsumerRepo } from "@sealant/db";
import {
  BoatAccountRouterAdapter,
  boatAccountCatalog,
  boatAccountControl,
} from "@sealant/workspaces";
import { Effect, FiberSet, Layer, Option, type Scope } from "effect";

import { fromPromise } from "../../sweep.js";
import { BoatAccounts } from "../accounts/service.js";
import { BoatAssemblyInputs } from "../inputs.js";
import type { AssemblyContext } from "../owners.js";
import { BoatStacks } from "../stacks/service.js";
import { BoatLaunching, type BoatLaunchingService } from "./service.js";

export const make: Effect.Effect<
  BoatLaunchingService,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatStacks | AssemblyContext | Scope.Scope
> = Effect.gen(function* () {
  const { launches, gateway, allocationsOnly } = yield* BoatAccounts;
  const input = yield* BoatAssemblyInputs;
  const stacks = yield* BoatStacks;
  // Promise code (the sweeps' passes, the adapters) runs on the assembly's services, as fibers
  // this layer's scope interrupts when it closes.
  const runAssembly = yield* FiberSet.makeRuntimePromise<AssemblyContext>();

  const router = new BoatAccountRouterAdapter({
    stacks: stacks.routing,
    resourceGateway: gateway !== undefined,
    ...(input.daemonTelemetry === undefined ? {} : { daemonTelemetry: input.daemonTelemetry }),
  });
  // Pins are the catalog repository's, any account's.
  const pins = yield* NativePublicationConsumerRepo;
  const registration = !launches
    ? undefined
    : {
        kind: "boat-native" as const,
        adapter: router,
        artifacts: boatAccountCatalog({
          stacks: stacks.routing,
          pins: { markConsumer: pins.markConsumer, release: pins.release },
        }),
      };
  const launchReport = {
    launches: registration !== undefined,
    defaultAccount: registration !== undefined && stacks.fallback !== undefined,
    resourceGateway: registration !== undefined && gateway !== undefined,
  };
  const control = allocationsOnly
    ? undefined
    : boatAccountControl((runId) =>
        fromPromise("boat_account_stack", () => stacks.ofRun(runId)).pipe(
          Effect.map((stack) => stack?.control),
        ),
      );
  const reportLaunch = async (worker: string, observedAt?: Date) => {
    // The install's own account launches only once sealant knows which wallet its key bills: until
    // then this worker says it cannot, and the API refuses a create that would need it.
    const installReady =
      launchReport.defaultAccount &&
      (await stacks.createWallet(null).catch(() => ({ kind: "unresolved" }) as const)).kind ===
        "known";
    await runAssembly(
      Effect.flatMap(BoatInstallRepo, (repo) =>
        repo.reportLaunch({
          worker,
          ...launchReport,
          defaultAccount: installReady,
          ...(observedAt === undefined ? {} : { observedAt }),
        }),
      ),
    );
  };
  return {
    registration,
    lifecycle: allocationsOnly ? undefined : router,
    control,
    launchReport,
    reportLaunch,
  };
});

/** Over the worker's settings, inputs, stacks and repositories. */
export const layer: Layer.Layer<
  BoatLaunching,
  never,
  BoatAccounts | BoatAssemblyInputs | BoatStacks | AssemblyContext
> = Layer.effect(BoatLaunching, Effect.map(make, Option.some));
