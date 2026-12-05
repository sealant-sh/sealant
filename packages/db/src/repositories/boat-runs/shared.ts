/**
 * What the Boat run repositories share: the run's record, its error, and the reads more than one
 * of them runs.
 */
import { boatRunSchema, type BoatRun } from "@sealant/validators";
import { and, eq, exists, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";

import { SealantDB } from "../../client/service.js";
import { boatRuns, type BoatRunRow } from "../../schema/boat-runs.js";
import { workspaceRuntimeInstances } from "../../schema/workspace-build-jobs.js";

/** Safe failure codes: no ciphertext, provider body or launch material. */
export class BoatRunStoreError extends Schema.TaggedError<BoatRunStoreError>()(
  "BoatRunStoreError",
  {
    code: Schema.Literals([
      "unavailable",
      "invalid-record",
      "binding-conflict",
      "pin-unavailable",
      "stale-transition",
      "run-stopped",
      "target-conflict",
      "account-unavailable",
    ]),
  },
) {
  override get message(): string {
    return `Boat run store: ${this.code}`;
  }
}

export type Failing<A> = Effect.Effect<A, BoatRunStoreError>;

export const stale = () => new BoatRunStoreError({ code: "stale-transition" });

/**
 * What an absence writes: when and how sealant knows, and it clears the hold and the sealed launch.
 */
export const absent = (basis: NonNullable<BoatRun["absentBasis"]>) => ({
  absentAt: sql`now()`,
  absentBasis: basis,
  heldReason: null,
  conflictingSandboxes: [],
  sealedLaunch: null,
  sealedExchange: null,
});

export const boundary = <A, E>(effect: Effect.Effect<A, E>): Failing<A> =>
  effect.pipe(
    Effect.mapError((error) =>
      error instanceof BoatRunStoreError ? error : new BoatRunStoreError({ code: "unavailable" }),
    ),
  );

// The wallet a run was made in is the account's to read (`boat-wallets.ts`), not the run's.
export const parsed = ({ boatWallet: _wallet, boatWalletState: _state, ...row }: BoatRunRow) =>
  Effect.try({
    try: () => Schema.decodeUnknownSync(boatRunSchema)(row),
    catch: () => new BoatRunStoreError({ code: "invalid-record" }),
  });

export const one = (rows: readonly BoatRunRow[]) =>
  rows[0] === undefined ? Effect.succeed(undefined) : parsed(rows[0]);

/** Database helpers the pieces of this repository share. */
export const makeQueries = (db: SealantDB["Service"]) => {
  const get = Effect.fnUntraced(function* (runId: string) {
    return yield* one(yield* db.select().from(boatRuns).where(eq(boatRuns.runId, runId)));
  });

  const required = (runId: string) =>
    get(runId).pipe(
      Effect.flatMap((run) => (run === undefined ? Effect.fail(stale()) : Effect.succeed(run))),
    );

  /** The run's runtime row is Boat's own row for it. */
  const runtimeOf = (...conditions: Parameters<typeof and>) =>
    exists(
      db
        .select({ one: sql`1` })
        .from(workspaceRuntimeInstances)
        .where(
          and(
            eq(workspaceRuntimeInstances.runId, boatRuns.runId),
            eq(workspaceRuntimeInstances.adapter, "boat"),
            // The runtime row keeps the publication id as text.
            sql`${workspaceRuntimeInstances.publicationId} = ${boatRuns.publicationId}::text`,
            ...conditions,
          ),
        ),
    );
  return { get, required, runtimeOf };
};
