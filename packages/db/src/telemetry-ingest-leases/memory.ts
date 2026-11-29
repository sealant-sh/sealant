import { Effect, Layer, Ref } from "effect";

import { TelemetryIngestLeases } from "./service.js";

interface Lease {
  readonly owner: string;
  readonly expiresAt: number;
}

/** Whether `owner` may take `lease` at `now`: no one holds it, it expired, or it is `owner`'s. */
const claimable = (lease: Lease | undefined, owner: string, now: Date) =>
  lease === undefined || lease.expiresAt <= now.getTime() || lease.owner === owner;

/**
 * The leases with no database, with the table's rules: a claim takes a missing, expired or own
 * lease; a renewal needs the lease held; a release drops only its owner's.
 */
export const makeMemory: Effect.Effect<TelemetryIngestLeases["Service"]> = Effect.map(
  Ref.make(new Map<string, Lease>()),
  (leases) => {
    return TelemetryIngestLeases.of({
      claim: (input) =>
        Ref.modify(leases, (current) => {
          if (!claimable(current.get(input.runId), input.owner, input.now)) return [false, current];
          const next = new Map(current);
          next.set(input.runId, {
            owner: input.owner,
            expiresAt: input.now.getTime() + input.ttlMillis,
          });
          return [true, next];
        }),
      renew: (input) =>
        Ref.modify(leases, (current) => {
          if (current.get(input.runId)?.owner !== input.owner) return [false, current];
          const next = new Map(current);
          next.set(input.runId, {
            owner: input.owner,
            expiresAt: input.now.getTime() + input.ttlMillis,
          });
          return [true, next];
        }),
      release: (input) =>
        Ref.update(leases, (current) => {
          if (current.get(input.runId)?.owner !== input.owner) return current;
          const next = new Map(current);
          next.delete(input.runId);
          return next;
        }),
    });
  },
);

/** One in-memory lease table; workers given the same layer in one graph share it. */
export const layerMemory: Layer.Layer<TelemetryIngestLeases> = Layer.effect(
  TelemetryIngestLeases,
  makeMemory,
);
