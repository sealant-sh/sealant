import {
  type BoatTunnelBinding,
  type BoatTunnelMaterial,
  type BoatTunnelReservation,
  type BoatNetworkIntent,
} from "@sealant/validators";
import { Context, Effect, Schema } from "effect";

export class BoatTunnelStoreError extends Schema.TaggedError<BoatTunnelStoreError>()(
  "BoatTunnelStoreError",
  {
    code: Schema.Literals([
      "unavailable",
      "invalid-record",
      "binding-conflict",
      "execution-unavailable",
      "ports-exhausted",
      "stale-transition",
      "operation-held",
    ]),
  },
) {
  override get message(): string {
    return `Boat tunnel store: ${this.code}`;
  }
}

/** The database owns port exclusion and the single winning sealed key installation. */
export interface BoatTunnelRepoService {
  readonly get: (
    id: string,
  ) => Effect.Effect<BoatTunnelReservation | undefined, BoatTunnelStoreError>;
  readonly reserve: (
    binding: BoatTunnelBinding,
    reservationId: string,
  ) => Effect.Effect<BoatTunnelReservation, BoatTunnelStoreError>;
  readonly install: (
    previous: BoatTunnelReservation,
    material: BoatTunnelMaterial,
  ) => Effect.Effect<BoatTunnelReservation, BoatTunnelStoreError>;
  /** Freeze setup before external effects. Changed boots, epochs and endpoints require canonical recovery. */
  readonly configure: (
    previous: BoatTunnelReservation,
    network: BoatNetworkIntent,
  ) => Effect.Effect<BoatTunnelReservation, BoatTunnelStoreError>;
  /** Serializes host I/O and close fencing without a database transaction across Docker calls. */
  readonly withHostLock: <A, E, R>(
    binding: BoatTunnelBinding,
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | BoatTunnelStoreError, R>;
  /** Records each host mutation before dispatch. Only the winning insert permits a call. */
  readonly beginUpdate: (
    previous: BoatTunnelReservation,
    operationId: string,
  ) => Effect.Effect<"issued" | "observe-only", BoatTunnelStoreError>;
  /** A positively returned host operation settles only its own outstanding request. */
  readonly endUpdate: (
    binding: BoatTunnelBinding,
    operationId: string,
  ) => Effect.Effect<void, BoatTunnelStoreError>;
  /** Irreversible barrier: waits out active host I/O, then fences and settles orphaned dispatch. */
  readonly freeze: (
    previous: BoatTunnelReservation,
    closeId: string,
  ) => Effect.Effect<BoatTunnelReservation, BoatTunnelStoreError>;

  /**
   * After host cleanup, releases the slot of a guest Boat positively no longer has (its run's row
   * is absent). Absence alone discharges it: no FINAL, deletion ledger or launch state is
   * required, because nothing can reach a VM that does not exist. The only release there is.
   * Two callers may release the same slot at once: what is stored decides, and the one that finds
   * it released, before its write or at it, succeeds as the one that released it does.
   */
  readonly releaseAbsent: (
    previous: BoatTunnelReservation,
  ) => Effect.Effect<void, BoatTunnelStoreError>;
}

/** Durable custody of a run's port and keys, released only once Boat no longer has its VM. */
export class BoatTunnelRepo extends Context.Service<BoatTunnelRepo, BoatTunnelRepoService>()(
  "@sealant/db/repositories/boat-tunnels/BoatTunnelRepo",
) {}
