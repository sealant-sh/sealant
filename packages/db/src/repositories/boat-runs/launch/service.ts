import type { BoatExecutionTarget, BoatRun, BoatRunIsolation } from "@sealant/validators";
import { Context } from "effect";

import type { Failing } from "../shared.js";

export interface BoatRunLaunchRepoService {
  /** Binds the VM's current boot as the run's target. Refused once the run is fenced or deleting. */
  readonly bind: (runId: string, target: BoatExecutionTarget) => Failing<BoatRun>;

  /** Reserves the bind exchange. A replay returns the first reservation, never a second key. */
  readonly beginExchange: (
    target: BoatExecutionTarget,
    exchange: {
      readonly exchangeId: string;
      readonly publicKey: string;
      readonly sealedExchange: string;
    },
  ) => Failing<BoatRun>;

  /** Seals the exchanged bearer and erases the exchange's private key. */
  readonly sealControl: (
    runId: string,
    exchangeId: string,
    sealedControl: string,
  ) => Failing<BoatRun>;

  /** Freezes the launch: its operation, digest and sealed material. Later calls change nothing. */
  readonly stage: (
    runId: string,
    admission: {
      readonly operationId: string;
      readonly epoch: number;
      readonly digest: string;
      readonly docker: boolean;
      readonly sealedLaunch: string;
    },
  ) => Failing<BoatRun>;

  /** Freezes the isolation receipts before the launch is pushed. Changed receipts never replace them. */
  readonly isolate: (runId: string, isolation: BoatRunIsolation) => Failing<BoatRun>;

  /** Issues the launch push. Refused once the run is fenced: fence and push compete on the row. */
  readonly issueLaunch: (runId: string) => Failing<BoatRun>;

  /** The agent acknowledged the launch. */
  readonly acceptLaunch: (runId: string) => Failing<BoatRun>;

  /**
   * Irreversible: nothing can start on the run's VM again. With no launch issued, nothing ever
   * ran on it, and the sealed bearer and launch are erased. With one issued, its daemon is left as
   * it is and its bearer kept, for FINAL. Returns the stored row, which says which.
   */
  readonly fence: (runId: string) => Failing<BoatRun>;
}

/**
 * A Boat run's launch on its VM: the bound boot, the control exchange and its sealed bearer, the
 * staged and isolated launch, and the fence that ends it.
 */
export class BoatRunLaunchRepo extends Context.Service<
  BoatRunLaunchRepo,
  BoatRunLaunchRepoService
>()("@sealant/db/repositories/boat-runs/launch/BoatRunLaunchRepo") {}
