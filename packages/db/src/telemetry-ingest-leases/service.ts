import { Context, type Effect, Schema } from "effect";

/** A lease operation that reached the database and failed there. */
export class TelemetryIngestLeaseError extends Schema.TaggedError<TelemetryIngestLeaseError>()(
  "TelemetryIngestLeaseError",
  {
    operation: Schema.Literals(["claim", "renew", "release"]),
    cause: Schema.Defect(),
  },
) {}

export interface LeaseInput {
  readonly runId: string;
  /** The worker asking: unique to one worker process. */
  readonly owner: string;
  /** The worker's clock now; the lease is held until `now + ttlMillis`. */
  readonly now: Date;
  readonly ttlMillis: number;
}

export interface Interface {
  /**
   * Takes the run's lease for `owner` when no one holds it, its holder's lease expired, or
   * `owner` holds it already, in one statement. Answers whether `owner` holds it now.
   */
  readonly claim: (input: LeaseInput) => Effect.Effect<boolean, TelemetryIngestLeaseError>;
  /** Extends the lease `owner` holds. False when `owner` no longer holds it: it expired and was taken. */
  readonly renew: (input: LeaseInput) => Effect.Effect<boolean, TelemetryIngestLeaseError>;
  /** Gives the run's lease up, if `owner` holds it. */
  readonly release: (input: {
    readonly runId: string;
    readonly owner: string;
  }) => Effect.Effect<void, TelemetryIngestLeaseError>;
}

/**
 * Which telemetry worker records an interactive run (`telemetry_ingest_leases`): of several
 * workers, the one holding the run's lease.
 */
export class TelemetryIngestLeases extends Context.Service<TelemetryIngestLeases, Interface>()(
  "@sealant/db/telemetry-ingest-leases/TelemetryIngestLeases",
) {}
