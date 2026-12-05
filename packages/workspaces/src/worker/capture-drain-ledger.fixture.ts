import {
  type DB,
  SealantDB,
  WorkspaceCaptureDeletionRepoLayer,
  WorkspaceCaptureDrainRepoLayer,
  WorkspaceCaptureObservationRepoLayer,
  WorkspaceCaptureRecoveryRepoLayer,
} from "@sealant/db";
import { Effect, Layer } from "effect";

import {
  databaseCaptureDrainLedger,
  type DatabaseCaptureDrainLedgerOptions,
} from "./capture-drain-ledger.js";
import type { CaptureDrainLedger } from "./capture-drain.js";

/** A test's ledger over `db`, on the repositories a worker's graph builds it on. */
export const captureDrainLedgerOn = (
  db: DB,
  options: DatabaseCaptureDrainLedgerOptions,
): CaptureDrainLedger =>
  Effect.runSync(
    databaseCaptureDrainLedger(options).pipe(
      Effect.provide(
        Layer.mergeAll(
          WorkspaceCaptureDrainRepoLayer.layer,
          WorkspaceCaptureObservationRepoLayer.layer,
          WorkspaceCaptureDeletionRepoLayer.layer,
          WorkspaceCaptureRecoveryRepoLayer.layer,
        ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
      ),
    ),
  );
