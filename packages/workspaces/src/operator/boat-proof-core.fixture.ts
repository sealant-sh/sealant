import { ManagedRuntime } from "effect";

import { boatProofServices, makeBoatProofCore } from "./boat-proof-core.js";

/** The proof core on a runtime of its own, as the operator script builds it; `dispose` ends it. */
export const testBoatProofCore = (input: Parameters<typeof boatProofServices>[0]) => {
  const runtime = ManagedRuntime.make(boatProofServices(input));
  return {
    ...makeBoatProofCore({
      config: input.config,
      builderOwner: input.builderOwner,
      api: input.api,
      run: (effect, options) => runtime.runPromise(effect, options),
    }),
    dispose: () => runtime.dispose(),
  };
};
