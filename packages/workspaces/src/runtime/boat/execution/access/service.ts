import type { CredentialCipherError } from "@sealant/credentials";
import type { BoatRun, BoatExecutionTarget } from "@sealant/validators";
import { Context, type Effect, type Redacted } from "effect";
import type { z } from "zod";

import type { BoatSecret } from "../../config.js";
import type { BoatHostedControl } from "../../connection.js";
import type {
  BoatAgentReply,
  BoatAgentRoute,
  BoatExecutionError,
  BoatGuestConnection,
  BoatLaunchMaterial,
  BoundRun,
  Failure,
  SealContext,
} from "../shared.js";

/**
 * What every guest call of a run is made with: its secrets sealed and opened under the context
 * they were sealed in, its row read as the launch owner sees it, and the hosted access Boat last
 * gave each run target (SLNT-1410), kept here so every piece reuses one answer.
 */
export interface BoatGuestAccessService {
  /** Seals `value` for `purpose` under the run's bound target and exchange. */
  readonly seal: (
    record: SealContext,
    purpose: string,
    value: Redacted.Redacted<unknown>,
  ) => Effect.Effect<string, CredentialCipherError>;
  /** Opens a sealed value; a value sealed under any other context fails `seal-context-mismatch`. */
  readonly open: <T>(
    record: SealContext,
    purpose: string,
    sealed: string,
    schema: z.ZodType<T>,
  ) => Effect.Effect<Redacted.Redacted<T>, BoatExecutionError | CredentialCipherError>;
  /** The run with its bind exchange reserved, by id. */
  readonly load: (runId: string) => Effect.Effect<BoundRun, Failure>;
  /** The run of exactly this target, with its bind exchange reserved. */
  readonly loadTarget: (target: BoatExecutionTarget) => Effect.Effect<BoundRun, Failure>;
  /** The launch must not have moved under an external call that read it. */
  readonly unchanged: (run: BoatRun) => Effect.Effect<void, Failure>;
  /** The sealed launch material, checked against the frozen digest. */
  readonly openMaterial: (
    run: BoundRun,
    sealed: string,
  ) => Effect.Effect<Redacted.Redacted<BoatLaunchMaterial>, Failure>;
  /** The run's bearer, opened under the context it was sealed in. Asks nothing of Boat. */
  readonly bearerOf: (run: BoundRun) => Effect.Effect<BoatSecret, Failure>;
  /** Asks Boat afresh for the target's hosted access, and keeps the answer for control. */
  readonly hostedOf: (
    target: BoatExecutionTarget,
  ) => Effect.Effect<BoatHostedControl, BoatExecutionError>;
  /** The run's bearer and hosted access as Boat answers it now. */
  readonly access: (run: BoundRun) => Effect.Effect<BoatGuestConnection, Failure>;
  /** `access` for a control connection: a hosted answer from the last `HOSTED_ACCESS_REUSE_MS`. */
  readonly controlAccess: (run: BoundRun) => Effect.Effect<BoatGuestConnection, Failure>;
  /**
   * Every secret value this launch handed the VM: the bearer, the hosted cookie and the launch's
   * secret environment. A material that no longer opens leaves the first two.
   */
  readonly launchSecrets: (
    run: BoundRun,
    connection: BoatGuestConnection,
  ) => Effect.Effect<readonly string[]>;
  /** One authenticated agent request. */
  readonly call: (
    connection: BoatGuestConnection,
    route: BoatAgentRoute,
    body?: Redacted.Redacted,
  ) => Effect.Effect<BoatAgentReply, BoatExecutionError>;
}

/** A Boat run's guest access, shared by every piece of its execution in one graph. */
export class BoatGuestAccess extends Context.Service<BoatGuestAccess, BoatGuestAccessService>()(
  "@sealant/workspaces/runtime/boat/execution/access/BoatGuestAccess",
) {}
