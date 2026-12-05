import { Context } from "effect";

import type { BoatAssemblyInput } from "./shared.js";

/**
 * What a worker's Boat is built from: its settings and resource host in production
 * (`boat-assembly.ts`), a test's fakes in a test.
 */
export class BoatAssemblyInputs extends Context.Service<BoatAssemblyInputs, BoatAssemblyInput>()(
  "@sealant/worker/workers/boat/inputs/BoatAssemblyInputs",
) {}
