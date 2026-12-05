import { type Effect, ManagedRuntime } from "effect";

import { boatProofServices, makeBoatProofCore, type BoatProofServices } from "./boat-proof-core.js";

/**
 * The proof core on a runtime of its own, as the operator script builds it: each read run on it,
 * as the Promise-shaped proof harness calls them. `dispose` ends it.
 */
export const testBoatProofCore = (input: Parameters<typeof boatProofServices>[0]) => {
  const runtime = ManagedRuntime.make(boatProofServices(input));
  const core = makeBoatProofCore({
    config: input.config,
    builderOwner: input.builderOwner,
    api: input.api,
  });
  const run = <A, E>(effect: Effect.Effect<A, E, BoatProofServices>) => runtime.runPromise(effect);
  return {
    publication: (...args: Parameters<typeof core.publication>) => run(core.publication(...args)),
    failure: (...args: Parameters<typeof core.failure>) => run(core.failure(...args)),
    runtime: (...args: Parameters<typeof core.runtime>) => run(core.runtime(...args)),
    accountInventory: (...args: Parameters<typeof core.accountInventory>) =>
      run(core.accountInventory(...args)),
    snapshotName: (...args: Parameters<typeof core.snapshotName>) =>
      run(core.snapshotName(...args)),
    withdraw: (...args: Parameters<typeof core.withdraw>) => run(core.withdraw(...args)),
    dispose: () => runtime.dispose(),
  };
};
