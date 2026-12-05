import {
  boatTunnelReservationSchema,
  nativeArtifactConsumerSchema,
  nativeConsumerStateSchema,
  type NativeArtifactConsumer,
  type NativeConsumerState,
} from "@sealant/validators";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { Effect, Layer, Result, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { boatTunnels } from "../../../schema/boat-tunnels.js";
import { workspaceAttempts } from "../../../schema/control-plane.js";
import {
  nativePublicationConsumers as consumers,
  nativePublications as publications,
} from "../../../schema/native-publications.js";
import { workspaceRuntimeInstances } from "../../../schema/workspace-build-jobs.js";
import {
  NativeCatalogStoreError,
  parseRow,
  consumerWhere,
  boundary,
  makeQueries,
} from "../shared.js";
import { NativePublicationConsumerRepo } from "./service.js";

export const make: Effect.Effect<NativePublicationConsumerRepo["Service"], never, SealantDB> =
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const { lock } = makeQueries(db);

    const changeConsumer = (
      consumerInput: NativeArtifactConsumer,
      publicationId: string,
      state: NativeConsumerState,
    ) =>
      db.transaction(() =>
        Effect.gen(function* () {
          const consumer = yield* Schema.decodeUnknownEffect(nativeArtifactConsumerSchema)(
            consumerInput,
          ).pipe(
            Effect.mapError(
              () => new NativeCatalogStoreError({ operation: "consumer", code: "invalid-input" }),
            ),
          );
          const [owner] = yield* lock(publicationId);
          if (owner === undefined)
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "consumer", code: "consumer-conflict" }),
            );
          yield* parseRow(owner);
          const [pin] = yield* db
            .select()
            .from(consumers)
            .where(consumerWhere(consumer))
            .for("update");
          if (
            pin === undefined ||
            pin.publicationId !== publicationId ||
            !Result.isSuccess(Schema.decodeUnknownResult(nativeConsumerStateSchema)(pin.state))
          )
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "consumer", code: "consumer-conflict" }),
            );
          if (pin.state === "released") {
            if (state === "released") return;
            return yield* Effect.fail(
              new NativeCatalogStoreError({ operation: "consumer", code: "consumer-released" }),
            );
          }
          if (state === "released") {
            const [run] = yield* db
              .select()
              .from(boatRuns)
              .where(eq(boatRuns.runId, consumer.runtimeInstanceId))
              .limit(1);
            if (run !== undefined) {
              const [runtime] = yield* db
                .select()
                .from(workspaceRuntimeInstances)
                .where(eq(workspaceRuntimeInstances.runId, consumer.runId));
              const [tunnel] = yield* db
                .select()
                .from(boatTunnels)
                .where(eq(boatTunnels.runtimeInstanceId, consumer.runtimeInstanceId));
              const reservation = Schema.decodeUnknownResult(boatTunnelReservationSchema)(
                tunnel?.record,
              );
              // The pin of a run that has a Boat row goes on one thing only: Boat's own word, on
              // that row, that it holds no VM for the run (its typed 404 for a VM seen past
              // creation, its completed deletion, or a create that was never issued or was
              // refused). Nothing of the VM can use the publication again, whatever the run's
              // runtime row says by now (the shared stop records that after the removal returns).
              // A run that had a tunnel releases its slot first, after host cleanup.
              if (
                run.absentAt === null ||
                run.publicationId !== publicationId ||
                (tunnel !== undefined &&
                  !(
                    Result.isSuccess(reservation) &&
                    reservation.success.released === true &&
                    tunnel.releasedAt !== null
                  )) ||
                runtime?.adapter !== "boat" ||
                runtime.resourceId !== run.sandboxId ||
                runtime.publicationId !== publicationId
              )
                return yield* Effect.fail(
                  new NativeCatalogStoreError({ operation: "consumer", code: "consumer-conflict" }),
                );
            }
          }
          yield* db
            .update(consumers)
            .set({ state, releasedAt: state === "released" ? sql`now()` : null })
            .where(consumerWhere(consumer));
        }),
      );
    return NativePublicationConsumerRepo.of({
      markConsumer: (consumer, id, state) =>
        boundary("markConsumer", changeConsumer(consumer, id, state)),
      release: (consumer, id) => boundary("release", changeConsumer(consumer, id, "released")),
      endedUnallocatedConsumers: (input) =>
        boundary(
          "endedUnallocatedConsumers",
          db
            .select({
              runId: consumers.runId,
              runtimeInstanceId: consumers.runtimeInstanceId,
              publicationId: consumers.publicationId,
            })
            .from(consumers)
            .innerJoin(publications, eq(publications.id, consumers.publicationId))
            .leftJoin(boatRuns, eq(boatRuns.runId, consumers.runtimeInstanceId))
            .leftJoin(
              workspaceRuntimeInstances,
              eq(workspaceRuntimeInstances.runId, consumers.runId),
            )
            .leftJoin(workspaceAttempts, eq(workspaceAttempts.id, consumers.runId))
            .where(
              and(
                eq(consumers.state, "pending"),
                eq(publications.deploymentId, input.deploymentId),
                isNull(boatRuns.runId),
                sql`(
                  (${workspaceRuntimeInstances.runId} is not null
                    and ${workspaceRuntimeInstances.status} in ('failed', 'stopped')
                    and (${workspaceRuntimeInstances.launchOwner} is null
                      or ${workspaceRuntimeInstances.launchLeaseExpiresAt} <= now()))
                  or (${workspaceRuntimeInstances.runId} is null
                    and ${workspaceAttempts.status} in ('failed', 'cancelled'))
                )`,
              ),
            )
            .orderBy(asc(consumers.runId))
            .limit(Math.max(1, Math.min(100, Math.round(input.limit))))
            .pipe(
              Effect.map((rows) =>
                rows.flatMap((row) => {
                  const consumer = Schema.decodeUnknownResult(nativeArtifactConsumerSchema)({
                    runId: row.runId,
                    runtimeInstanceId: row.runtimeInstanceId,
                  });
                  return Result.isSuccess(consumer)
                    ? [{ consumer: consumer.success, publicationId: row.publicationId }]
                    : [];
                }),
              ),
            ),
        ),
    });
  });

export const layer: Layer.Layer<NativePublicationConsumerRepo, never, SealantDB> = Layer.effect(
  NativePublicationConsumerRepo,
  make,
);
