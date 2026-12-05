import { and, eq, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { workspaceCaptureDrains } from "../../../schema.js";
import {
  withRepoError,
  leaseExpiry,
  NO_DELETION,
  deletionColumns,
  markCurrentWriter,
  recoveryClaimColumns,
  lockedDeletionColumns,
  deletionEvidenceCurrent,
  nowMicroseconds,
  settleRequest,
} from "../shared.js";
import { WorkspaceCaptureDeletionRepo } from "./service.js";

export const make: Effect.Effect<WorkspaceCaptureDeletionRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    return WorkspaceCaptureDeletionRepo.of({
      authorizeDeletion: (input) =>
        withRepoError(
          "authorizeDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const [current] = yield* tx
                .select({
                  evidenceVersion: workspaceCaptureDrains.evidenceVersion,
                  observationFences: workspaceCaptureDrains.observationFences,
                  ...deletionColumns,
                  ...recoveryClaimColumns,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current === undefined) {
                return "changed" as const;
              }
              if (current.deletionState === "deleted") {
                return "deleted" as const;
              }
              if (current.deletionState === "deleting-issued") {
                // Issued: never re-authorized over. Its issuer still holds it, or nobody knows
                // whether the runtime carried it out until it is inspected (review 8 #7).
                return current.deletionLive ? ("held" as const) : ("unresolved" as const);
              }
              if (
                current.recoveryLive &&
                current.recoveryLeaseToken !== (input.recoveryToken ?? null)
              ) {
                // A recovery attempt was admitted under its live claim: only that attempt removes
                // the executor until the claim ends (review 10 residual 2).
                return "recovering" as const;
              }
              if (
                current.deletionState === "deleting" &&
                current.deletionLive &&
                current.deletionToken !== input.token
              ) {
                return "held" as const;
              }
              if (
                current.evidenceVersion !== input.evidenceVersion ||
                Object.keys(current.observationFences).length > 0
              ) {
                return "changed" as const;
              }
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  deletionState: "deleting",
                  deletionToken: input.token,
                  deletionEvidenceVersion: input.evidenceVersion,
                  deletionAuthorizedAt: sql`now()`,
                  deletionExpiresAt: leaseExpiry(input.leaseMs),
                  deletionIssuedAt: null,
                  deletionRequests: [],
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return "authorized" as const;
            }),
          ),
        ),

      confirmDeletion: (input) =>
        withRepoError(
          "confirmDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const [current] = yield* tx
                .select(lockedDeletionColumns)
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current === undefined || current.deletionToken !== input.token) {
                return false;
              }
              if (
                current.deletionState !== "deleting-issued" &&
                !(current.deletionState === "deleting" && deletionEvidenceCurrent(current))
              ) {
                return false;
              }
              yield* tx
                .update(workspaceCaptureDrains)
                .set({ deletionExpiresAt: leaseExpiry(input.leaseMs) })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return true;
            }),
          ),
        ),

      issueDeletion: (input) =>
        withRepoError(
          "issueDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const [current] = yield* tx
                .select({
                  ...lockedDeletionColumns,
                  deletionRequests: workspaceCaptureDrains.deletionRequests,
                  now: nowMicroseconds,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current === undefined || current.deletionToken !== input.token) {
                return false;
              }
              if (
                current.deletionState !== "deleting" &&
                current.deletionState !== "deleting-issued"
              ) {
                return false;
              }
              // Every request sent needs the evidence the removal was authorized on to stand,
              // the first and every one sent again alike (review 10 #4, decision 31): a request
              // already out stays exclusionary whatever the evidence does, but it gives no
              // permission to send another once the evidence moved.
              if (!deletionEvidenceCurrent(current)) {
                if (current.deletionState === "deleting-issued") {
                  // Taken over to be issued again, and the evidence moved since: nothing more is
                  // sent. The request already out stays issued; its hold ends now, so it is
                  // settled from the runtime (`outstanding` until its bound passes).
                  yield* tx
                    .update(workspaceCaptureDrains)
                    .set({ deletionExpiresAt: sql`now()` })
                    .where(eq(workspaceCaptureDrains.runId, input.runId));
                }
                return false;
              }
              // A token sends one request: its outcome is its own (review 11 #3).
              if (current.deletionRequests.some((request) => request.id === input.token)) {
                return false;
              }
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  deletionState: "deleting-issued",
                  deletionExpiresAt: leaseExpiry(input.leaseMs),
                  deletionIssuedAt: sql`now()`,
                  deletionRequests: [
                    ...current.deletionRequests,
                    { id: input.token, issuedAt: Number(current.now), outcome: "unknown" },
                  ],
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return true;
            }),
          ),
        ),

      reconcileIssuedDeletion: (input) =>
        withRepoError(
          "reconcileIssuedDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              yield* markCurrentWriter(tx);
              const fenceMs = input.fenceMs;
              const [current] = yield* tx
                .select({
                  ...lockedDeletionColumns,
                  deletionRequests: workspaceCaptureDrains.deletionRequests,
                  // The runtime's bound on a removal request has passed since it was last
                  // issued, and since every request whose outcome is unknown was sent: nothing
                  // they sent can still act (review 9 #5, review 11 #3).
                  fenced:
                    fenceMs === undefined
                      ? sql<boolean>`false`
                      : sql<boolean>`coalesce(${workspaceCaptureDrains.deletionIssuedAt} + (${Math.max(0, Math.round(fenceMs))} * interval '1 millisecond') <= now(), false)
                          AND NOT EXISTS (
                            SELECT 1 FROM jsonb_array_elements(${workspaceCaptureDrains.deletionRequests}) AS request(value)
                            WHERE request.value ->> 'outcome' = 'unknown'
                              AND (request.value ->> 'issuedAt')::bigint + ${Math.max(0, Math.round(fenceMs)) * 1000} > (extract(epoch FROM now()) * 1000000)::bigint)`,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (current?.deletionState === "deleted") {
                return "already-deleted" as const;
              }
              if (current === undefined || current.deletionState !== "deleting-issued") {
                return "none" as const;
              }
              if (current.deletionLive) {
                return "held" as const;
              }
              if (input.runtime === "gone") {
                yield* tx
                  .update(workspaceCaptureDrains)
                  .set({
                    deletionState: "deleted",
                    deletionExpiresAt: null,
                    evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                  })
                  .where(eq(workspaceCaptureDrains.runId, input.runId));
                return "deleted" as const;
              }
              if (deletionEvidenceCurrent(current)) {
                // The evidence it was authorized on still stands: taken over, issued again.
                yield* tx
                  .update(workspaceCaptureDrains)
                  .set({
                    deletionToken: input.token,
                    deletionExpiresAt: leaseExpiry(input.leaseMs),
                  })
                  .where(eq(workspaceCaptureDrains.runId, input.runId));
                return "reissue" as const;
              }
              if (
                input.reauthorizedVersion !== undefined &&
                input.reauthorizedVersion === current.evidenceVersion &&
                Object.keys(current.observationFences).length === 0
              ) {
                // The evidence changed, but what it says now authorizes the same removal.
                yield* tx
                  .update(workspaceCaptureDrains)
                  .set({
                    deletionToken: input.token,
                    deletionEvidenceVersion: current.evidenceVersion,
                    deletionExpiresAt: leaseExpiry(input.leaseMs),
                  })
                  .where(eq(workspaceCaptureDrains.runId, input.runId));
                return "reissue" as const;
              }
              if (!current.fenced) {
                // The evidence changed, so it may not be issued again; but the request already
                // sent may still act, so it stays issued: nothing observed, nothing recovered.
                return "outstanding" as const;
              }
              // Every request it sent whose outcome was unknown is past the runtime's bound: it is
              // recorded `fenced` (it can no longer act), as the table's trigger requires of any
              // write ending an issued removal other than as 'deleted'.
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  ...NO_DELETION,
                  deletionRequests: current.deletionRequests.map((request) =>
                    request.outcome === "unknown"
                      ? { ...request, outcome: "fenced" as const }
                      : request,
                  ),
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return "released" as const;
            }),
          ),
        ),

      completeDeletion: (input) =>
        withRepoError(
          "completeDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              // The runtime removed it: this writer knows it, whatever is on record (review 11 #4
              // refuses the same write from a writer from before the unsaved record).
              yield* markCurrentWriter(tx);
              const [current] = yield* tx
                .select({
                  ...deletionColumns,
                  deletionRequests: workspaceCaptureDrains.deletionRequests,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              const held =
                current !== undefined &&
                (current.deletionState === "deleting" ||
                  current.deletionState === "deleting-issued") &&
                current.deletionToken === input.token;
              yield* tx
                .update(workspaceCaptureDrains)
                .set({
                  deletionState: "deleted",
                  deletionToken: input.token,
                  deletionExpiresAt: null,
                  deletionRequests: settleRequest(
                    current?.deletionRequests ?? [],
                    input.token,
                    "done",
                  ),
                  evidenceVersion: sql`${workspaceCaptureDrains.evidenceVersion} + 1`,
                })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
              return held;
            }),
          ),
        ),

      releaseDeletion: (input) =>
        withRepoError(
          "releaseDeletion",
          db.transaction((tx) =>
            Effect.gen(function* () {
              // A definitive refusal may give an issued removal up: this writer knows it.
              yield* markCurrentWriter(tx);
              const [current] = yield* tx
                .select({
                  ...deletionColumns,
                  deletionRequests: workspaceCaptureDrains.deletionRequests,
                })
                .from(workspaceCaptureDrains)
                .where(eq(workspaceCaptureDrains.runId, input.runId))
                .for("update");
              if (
                current === undefined ||
                (current.deletionState !== "deleting" &&
                  current.deletionState !== "deleting-issued")
              ) {
                return;
              }
              // The refusal settles the request `token` sent, and only it (review 11 #3,
              // decision 34).
              const requests = settleRequest(current.deletionRequests, input.token, "refused");
              if (current.deletionToken !== input.token) {
                // Another holds the removal now: the refused request is settled, nothing else.
                if (
                  current.deletionRequests.some(
                    (request) => request.id === input.token && request.outcome === "unknown",
                  )
                ) {
                  yield* tx
                    .update(workspaceCaptureDrains)
                    .set({ deletionRequests: requests })
                    .where(eq(workspaceCaptureDrains.runId, input.runId));
                }
                return;
              }
              if (requests.some((request) => request.outcome === "unknown")) {
                // An earlier request's outcome is unknown and may still act: the removal stays
                // issued and exclusionary, its hold ended, settled from the runtime.
                yield* tx
                  .update(workspaceCaptureDrains)
                  .set({ deletionRequests: requests, deletionExpiresAt: sql`now()` })
                  .where(eq(workspaceCaptureDrains.runId, input.runId));
                return;
              }
              // Every request it sent is settled, the refused one on this row: given up.
              yield* tx
                .update(workspaceCaptureDrains)
                .set({ ...NO_DELETION, deletionRequests: requests })
                .where(eq(workspaceCaptureDrains.runId, input.runId));
            }),
          ),
        ),

      lapseIssuedDeletion: (input) =>
        withRepoError(
          "lapseIssuedDeletion",
          db
            .update(workspaceCaptureDrains)
            .set({ deletionExpiresAt: sql`now()` })
            .where(
              and(
                eq(workspaceCaptureDrains.runId, input.runId),
                eq(workspaceCaptureDrains.deletionState, "deleting-issued"),
                eq(workspaceCaptureDrains.deletionToken, input.token),
              ),
            )
            .pipe(Effect.asVoid),
        ),
    });
  });

export const layer: Layer.Layer<WorkspaceCaptureDeletionRepo, never, SealantDB> = Layer.effect(
  WorkspaceCaptureDeletionRepo,
  make,
);
