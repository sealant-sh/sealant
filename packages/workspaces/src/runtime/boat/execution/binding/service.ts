import type { BoatExecutionTarget } from "@sealant/validators";
import { Context, type Effect } from "effect";

import type { Failure } from "../shared.js";

/** A run's bind exchange with its agent, and the bearer it seals. */
export interface BoatGuestBindingService {
  /**
   * Replays only the reserved exchange; a different target or boot refuses. Returns the binding
   * receipt: a digest of the public bind (identity, boot, operation), the same on every replay.
   */
  readonly exchange: (target: BoatExecutionTarget) => Effect.Effect<string, Failure>;
  /**
   * Opens the run's sealed bearer under the context it was sealed in, and nothing else: no Boat
   * request, no agent request. Fails if it does not open. A running session whose bearer no longer
   * opens cannot be drained, so the worker checks every one at start and says so.
   */
  readonly verifyBearer: (runId: string) => Effect.Effect<void, Failure>;
}

/** Owns sealed bootstrap: the exchange is reserved once per run and replayed, never repeated. */
export class BoatGuestBinding extends Context.Service<BoatGuestBinding, BoatGuestBindingService>()(
  "@sealant/workspaces/runtime/boat/execution/binding/BoatGuestBinding",
) {}
