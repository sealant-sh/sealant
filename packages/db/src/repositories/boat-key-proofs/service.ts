import { Context, Effect, Schema } from "effect";

/** Safe failure codes: never a key or a provider body. */
export class BoatKeyProofStoreError extends Schema.TaggedError<BoatKeyProofStoreError>()(
  "BoatKeyProofStoreError",
  { code: Schema.Literal("unavailable") },
) {
  override get message(): string {
    return `Boat key proof store: ${this.code}`;
  }
}

export type Failing<A> = Effect.Effect<A, BoatKeyProofStoreError>;

/** One full check as its ledger holds it. */
export interface BoatKeyProofRecord {
  readonly id: string;
  /** A stored account's id, or `default`. */
  readonly account: string;
  readonly createKey: string;
  readonly snapshotName: string;
  readonly startedAt: Date;
  readonly claimedUntil: Date;
  readonly createIssuedAt: Date | null;
  readonly sandboxId: string | null;
  readonly saveIssuedAt: Date | null;
  readonly vmDeletedAt: Date | null;
  readonly snapshotDeletedAt: Date | null;
  readonly finishedAt: Date | null;
  readonly cleanupPending: boolean;
  readonly result: unknown;
  /**
   * The wallet the check made its VM and snapshot in (null: the key's only one), named on every
   * request about them; undefined while sealant does not know it (a check made before wallets were
   * recorded, by an account with no pin), or Boat has them in no wallet the key can bill.
   */
  readonly wallet: string | null | undefined;
}

/**
 * The ledger of full checks of Boat keys. Every write that precedes a Boat call that may create
 * something (`createIssued`, `saveIssued`) commits before the call is sent, so the sweep always
 * knows what to look for.
 */
export interface BoatKeyProofRepoService {
  /** Starts a check, unless one of the same account is unfinished: then `running`. */
  readonly start: (input: {
    readonly id: string;
    readonly account: string;
    readonly createKey: string;
    readonly snapshotName: string;
    readonly startedAt: Date;
    readonly claimedUntil: Date;
    /** The wallet the check's client names (null: none). Recorded with the check. */
    readonly wallet: string | null;
  }) => Failing<"started" | "running" | "wallet-changed">;
  readonly createIssued: (id: string, at: Date) => Failing<void>;
  readonly sandboxSeen: (id: string, sandboxId: string) => Failing<void>;
  readonly saveIssued: (id: string, at: Date) => Failing<void>;
  readonly vmDeleted: (id: string, at: Date) => Failing<void>;
  readonly snapshotDeleted: (id: string, at: Date) => Failing<void>;
  /** The check's end: its result, and whether Boat may still hold what it made. */
  readonly finish: (
    id: string,
    input: { readonly at: Date; readonly result: unknown; readonly cleanupPending: boolean },
  ) => Failing<void>;
  /**
   * The checks the sweep takes over: unfinished ones whose claim has passed (their process
   * stopped), and finished ones whose cleanup is pending.
   */
  readonly toSweep: (now: Date) => Failing<readonly BoatKeyProofRecord[]>;
  /** The sweep's end for a check: nothing of it is left in Boat. Finishes it if it was not. */
  readonly settle: (
    id: string,
    input: { readonly at: Date; readonly result: unknown },
  ) => Failing<void>;
  /** Each account's last finished check, by account. */
  readonly latest: () => Failing<ReadonlyMap<string, BoatKeyProofRecord>>;
  readonly get: (id: string) => Failing<BoatKeyProofRecord | undefined>;
  /**
   * The account's checks Boat may still hold something of: unfinished, or finished with their
   * cleanup pending. While there is one, the account keeps its key: no removal, no rotation.
   */
  readonly outstanding: (account: string) => Failing<readonly BoatKeyProofRecord[]>;
}

export class BoatKeyProofRepo extends Context.Service<BoatKeyProofRepo, BoatKeyProofRepoService>()(
  "@sealant/db/repositories/boat-key-proofs/BoatKeyProofRepo",
) {}
