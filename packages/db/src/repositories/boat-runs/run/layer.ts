import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { boatTunnels } from "../../../schema/boat-tunnels.js";
import { nativePublicationConsumers } from "../../../schema/native-publications.js";
import {
  workspaceCaptureDrains,
  workspaceRuntimeInstances,
  workspaceRuntimeInstanceStatusValues,
} from "../../../schema/workspace-build-jobs.js";
import { BoatRunStoreError, boundary, one, makeQueries } from "../shared.js";
import { BoatRunRepo, type BoatRunRepoService } from "./service.js";

const page = (input: { readonly limit: number }) =>
  Number.isInteger(input.limit) && input.limit >= 1 && input.limit <= 100
    ? Effect.void
    : Effect.fail(new BoatRunStoreError({ code: "invalid-record" }));

const active = and(
  eq(workspaceRuntimeInstances.adapter, "boat"),
  inArray(workspaceRuntimeInstances.status, ["pending", "running", "ready"]),
  isNull(workspaceRuntimeInstances.stopReason),
);

export const make: Effect.Effect<BoatRunRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { get } = makeQueries(db);

    const getBySandbox = Effect.fnUntraced(function* (
      input: Parameters<BoatRunRepoService["getBySandbox"]>[0],
    ) {
      return yield* one(
        yield* db
          .select()
          .from(boatRuns)
          .where(
            and(
              eq(boatRuns.deploymentId, input.deploymentId),
              eq(boatRuns.sandboxId, input.sandboxId),
            ),
          ),
      );
    });

    const locateSandbox = Effect.fnUntraced(function* (sandboxId: string) {
      return yield* db
        .select({
          runId: boatRuns.runId,
          deploymentId: boatRuns.deploymentId,
          accountId: boatRuns.accountId,
        })
        .from(boatRuns)
        .where(eq(boatRuns.sandboxId, sandboxId))
        .limit(2);
    });

    const list = Effect.fnUntraced(function* (
      input: Parameters<BoatRunRepoService["list"]>[0],
      ...conditions: Parameters<typeof and>
    ) {
      yield* page(input);
      const rows = yield* db
        .select({ id: boatRuns.runId })
        .from(boatRuns)
        .where(
          and(
            eq(boatRuns.deploymentId, input.deploymentId),
            input.after === undefined ? undefined : gt(boatRuns.runId, input.after),
            ...conditions,
          ),
        )
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      return rows.map((row) => row.id);
    });

    const listTunnelled = Effect.fnUntraced(function* (
      input: Parameters<BoatRunRepoService["listTunnelled"]>[0],
    ) {
      yield* page(input);
      const rows = yield* db
        .select({ id: boatRuns.runId })
        .from(boatRuns)
        .innerJoin(boatTunnels, eq(boatTunnels.runtimeInstanceId, boatRuns.runId))
        .innerJoin(workspaceRuntimeInstances, eq(workspaceRuntimeInstances.runId, boatRuns.runId))
        .where(
          and(
            eq(boatRuns.deploymentId, input.deploymentId),
            // Bound, and neither held, deleting nor gone.
            isNotNull(boatRuns.target),
            isNull(boatRuns.deletionClaimedAt),
            isNull(boatRuns.deletionOperationId),
            isNull(boatRuns.absentAt),
            isNull(boatRuns.resources),
            eq(boatTunnels.gatewayHostId, input.gatewayHostId),
            isNull(boatTunnels.releasedAt),
            // The same active run `isActive` reads.
            active,
            input.after === undefined ? undefined : gt(boatRuns.runId, input.after),
          ),
        )
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      return rows.map((row) => row.id);
    });

    const listUnsettled = Effect.fnUntraced(function* (
      input: Parameters<BoatRunRepoService["listUnsettled"]>[0],
    ) {
      yield* page(input);
      // Five sets, each read through an index of its own and cut to a page before they are merged:
      // the page of their union is within the union of their pages. The first four read no settled
      // run; the last reads the runs that never had a VM.
      const paged = and(
        eq(boatRuns.deploymentId, input.deploymentId),
        input.after === undefined ? undefined : gt(boatRuns.runId, input.after),
      );
      const present = db
        .select({ id: boatRuns.runId })
        .from(boatRuns)
        .where(and(paged, isNull(boatRuns.absentAt)))
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      const tunnelled = db
        .select({ id: boatRuns.runId })
        .from(boatTunnels)
        .innerJoin(boatRuns, eq(boatRuns.runId, boatTunnels.runtimeInstanceId))
        .where(and(paged, isNull(boatTunnels.releasedAt)))
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      const pinned = db
        .select({ id: boatRuns.runId })
        .from(nativePublicationConsumers)
        .innerJoin(boatRuns, eq(boatRuns.runId, nativePublicationConsumers.runId))
        .where(and(paged, ne(nativePublicationConsumers.state, "released")))
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      const unstopped = db
        .select({ id: boatRuns.runId })
        .from(workspaceRuntimeInstances)
        .innerJoin(boatRuns, eq(boatRuns.runId, workspaceRuntimeInstances.runId))
        .where(
          and(
            paged,
            eq(workspaceRuntimeInstances.adapter, "boat"),
            // Every status but `stopped`, named so the (adapter, status) index reads them.
            inArray(
              workspaceRuntimeInstances.status,
              workspaceRuntimeInstanceStatusValues.filter((status) => status !== "stopped"),
            ),
            or(
              isNotNull(workspaceRuntimeInstances.stopReason),
              eq(workspaceRuntimeInstances.status, "failed"),
            ),
          ),
        )
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      const unended = db
        .select({ id: boatRuns.runId })
        .from(boatRuns)
        .where(
          and(
            paged,
            isNull(boatRuns.sandboxId),
            // Not what the sweep leaves a launch with no VM as: gone (discarded, if its owner
            // asked), not retained, its capture token cleared. Read as a value per run, by the
            // record's key: a join here is planned as a scan of every capture record there is.
            sql`(select ${workspaceCaptureDrains.retainedAt} is not null or ${workspaceCaptureDrains.captureTokenSealed} is not null or ${workspaceCaptureDrains.state} is distinct from (case when ${workspaceCaptureDrains.discardRequestedAt} is null then 'gone' else 'discarded' end) from ${workspaceCaptureDrains} where ${workspaceCaptureDrains.runId} = ${boatRuns.runId})`,
          ),
        )
        .orderBy(asc(boatRuns.runId))
        .limit(input.limit);
      const rows = yield* present
        .union(tunnelled)
        .union(pinned)
        .union(unstopped)
        .union(unended)
        .orderBy((fields) => asc(fields.id))
        .limit(input.limit);
      return rows.map((row) => row.id);
    });

    const isActive = Effect.fnUntraced(function* (runId: string) {
      const [row] = yield* db
        .select({ id: workspaceRuntimeInstances.runId })
        .from(workspaceRuntimeInstances)
        .where(and(eq(workspaceRuntimeInstances.runId, runId), active));
      return row !== undefined;
    });

    const launchInFlight = Effect.fnUntraced(function* (runId: string) {
      const [row] = yield* db
        .select({ id: workspaceRuntimeInstances.runId })
        .from(workspaceRuntimeInstances)
        .where(
          and(
            eq(workspaceRuntimeInstances.runId, runId),
            eq(workspaceRuntimeInstances.status, "pending"),
            // Boat launches always name their owner; its lease is read by the database clock.
            isNotNull(workspaceRuntimeInstances.launchOwner),
            gt(workspaceRuntimeInstances.launchLeaseExpiresAt, sql`now()`),
          ),
        );
      return row !== undefined;
    });

    const createAgeMs = Effect.fnUntraced(function* (runId: string) {
      const [row] = yield* db
        .select({
          age: sql<
            string | null
          >`(extract(epoch from (now() - ${boatRuns.createIssuedAt})) * 1000)::text`,
        })
        .from(boatRuns)
        .where(eq(boatRuns.runId, runId));
      return row?.age == null ? undefined : Number(row.age);
    });
    return BoatRunRepo.of({
      get: (runId) => boundary(get(runId)),
      getBySandbox: (input) => boundary(getBySandbox(input)),
      locateSandbox: (sandboxId) => boundary(locateSandbox(sandboxId)),
      list: (input) => boundary(list(input)),
      listTunnelled: (input) => boundary(listTunnelled(input)),
      listBearing: (input) =>
        boundary(list(input, isNotNull(boatRuns.sealedControl), isNull(boatRuns.absentAt))),
      listUnresolved: (input) =>
        boundary(list(input, isNull(boatRuns.sandboxId), isNull(boatRuns.absentAt))),
      listUnsettled: (input) => boundary(listUnsettled(input)),
      isActive: (runId) => boundary(isActive(runId)),
      launchInFlight: (runId) => boundary(launchInFlight(runId)),
      createAgeMs: (runId) => boundary(createAgeMs(runId)),
    });
  },
);

export const layer: Layer.Layer<BoatRunRepo, never, SealantDB> = Layer.effect(BoatRunRepo, make);
