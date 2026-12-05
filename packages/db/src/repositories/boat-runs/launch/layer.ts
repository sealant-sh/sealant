import { isDeepStrictEqual } from "node:util";

import {
  boatExecutionTargetSchema,
  boatRunIsolationSchema,
  type BoatExecutionTarget,
  type BoatRunIsolation,
} from "@sealant/validators";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Layer, Schema } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatRuns } from "../../../schema/boat-runs.js";
import { workspaceRuntimeInstances } from "../../../schema/workspace-build-jobs.js";
import { BoatRunStoreError, stale, boundary, one, makeQueries } from "../shared.js";
import { BoatRunLaunchRepo, type BoatRunLaunchRepoService } from "./service.js";

export const make: Effect.Effect<BoatRunLaunchRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;
    const { runtimeOf, required, get } = makeQueries(db);

    const bind = Effect.fnUntraced(function* (runId: string, raw: BoatExecutionTarget) {
      const target = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(boatExecutionTargetSchema)(raw),
        catch: () => new BoatRunStoreError({ code: "invalid-record" }),
      });
      const bound = yield* one(
        yield* db
          .update(boatRuns)
          .set({ target })
          .where(
            and(
              eq(boatRuns.runId, runId),
              eq(boatRuns.sandboxId, target.sandboxId),
              isNull(boatRuns.target),
              isNull(boatRuns.fencedAt),
              isNull(boatRuns.heldReason),
              isNull(boatRuns.deletionClaimedAt),
              isNull(boatRuns.deletionOperationId),
              isNull(boatRuns.absentAt),
              runtimeOf(eq(workspaceRuntimeInstances.resourceId, boatRuns.sandboxId)),
            ),
          )
          .returning(),
      );
      if (bound !== undefined) return bound;
      const saved = yield* required(runId);
      if (isDeepStrictEqual(saved.target, target)) return saved;
      return yield* Effect.fail(stale());
    });

    const beginExchange = Effect.fnUntraced(function* (
      target: BoatExecutionTarget,
      exchange: Parameters<BoatRunLaunchRepoService["beginExchange"]>[1],
    ) {
      yield* db
        .update(boatRuns)
        .set({
          exchangeId: exchange.exchangeId,
          exchangePublicKey: exchange.publicKey,
          sealedExchange: exchange.sealedExchange,
        })
        .where(
          and(
            eq(boatRuns.runId, target.runId),
            sql`${boatRuns.target} = ${JSON.stringify(target)}::jsonb`,
            isNull(boatRuns.exchangeId),
            isNull(boatRuns.fencedAt),
          ),
        );
      const saved = yield* get(target.runId);
      if (saved === undefined || !isDeepStrictEqual(saved.target, target))
        return yield* Effect.fail(new BoatRunStoreError({ code: "target-conflict" }));
      return saved;
    });

    const sealControl = Effect.fnUntraced(function* (
      runId: string,
      exchangeId: string,
      sealedControl: string,
    ) {
      const sealed = yield* one(
        yield* db
          .update(boatRuns)
          .set({ sealedControl, sealedExchange: null })
          .where(
            and(
              eq(boatRuns.runId, runId),
              eq(boatRuns.exchangeId, exchangeId),
              isNull(boatRuns.sealedControl),
              isNotNull(boatRuns.sealedExchange),
              isNull(boatRuns.fencedAt),
            ),
          )
          .returning(),
      );
      if (sealed !== undefined) return sealed;
      const saved = yield* required(runId);
      // A concurrent exact transition is successful; randomized encryption is compared by its caller.
      if (saved.sealedControl === sealedControl) return saved;
      return yield* Effect.fail(stale());
    });

    const stage = Effect.fnUntraced(function* (
      runId: string,
      admission: Parameters<BoatRunLaunchRepoService["stage"]>[1],
    ) {
      const staged = yield* one(
        yield* db
          .update(boatRuns)
          .set({
            admissionOperationId: admission.operationId,
            admissionEpoch: admission.epoch,
            admissionDigest: admission.digest,
            docker: admission.docker,
            sealedLaunch: admission.sealedLaunch,
          })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNotNull(boatRuns.sealedControl),
              isNull(boatRuns.admissionOperationId),
              isNull(boatRuns.fencedAt),
            ),
          )
          .returning(),
      );
      return staged ?? (yield* Effect.fail(stale()));
    });

    const isolate = Effect.fnUntraced(function* (runId: string, raw: BoatRunIsolation) {
      const isolation = yield* Effect.try({
        try: () => Schema.decodeUnknownSync(boatRunIsolationSchema)(raw),
        catch: () => new BoatRunStoreError({ code: "invalid-record" }),
      });
      const isolated = yield* one(
        yield* db
          .update(boatRuns)
          .set({ isolation })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNull(boatRuns.isolation),
              isNotNull(boatRuns.admissionOperationId),
              isNull(boatRuns.fencedAt),
            ),
          )
          .returning(),
      );
      if (isolated !== undefined) return isolated;
      const saved = yield* required(runId);
      if (saved.fencedAt === null && isDeepStrictEqual(saved.isolation, isolation)) return saved;
      return yield* Effect.fail(stale());
    });

    const issueLaunch = Effect.fnUntraced(function* (runId: string) {
      const issued = yield* one(
        yield* db
          .update(boatRuns)
          .set({ launchIssuedAt: sql`now()` })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNull(boatRuns.launchIssuedAt),
              isNull(boatRuns.fencedAt),
              isNotNull(boatRuns.sealedLaunch),
              isNotNull(boatRuns.isolation),
            ),
          )
          .returning(),
      );
      return issued ?? (yield* Effect.fail(stale()));
    });

    const acceptLaunch = Effect.fnUntraced(function* (runId: string) {
      const accepted = yield* one(
        yield* db
          .update(boatRuns)
          .set({ launchAcceptedAt: sql`now()` })
          .where(
            and(
              eq(boatRuns.runId, runId),
              isNotNull(boatRuns.launchIssuedAt),
              isNull(boatRuns.launchAcceptedAt),
              isNull(boatRuns.fencedAt),
            ),
          )
          .returning(),
      );
      if (accepted !== undefined) return accepted;
      const saved = yield* required(runId);
      if (saved.launchAcceptedAt !== null && saved.fencedAt === null) return saved;
      return yield* Effect.fail(stale());
    });

    const fence = Effect.fnUntraced(function* (runId: string) {
      const unlaunched = sql`${boatRuns.launchIssuedAt} is null`;
      const fenced = yield* one(
        yield* db
          .update(boatRuns)
          .set({
            fencedAt: sql`coalesce(${boatRuns.fencedAt}, now())`,
            sealedExchange: null,
            // A launch never pushed is never pushed now: its bearer and its material have no use.
            sealedControl: sql`case when ${unlaunched} then null else ${boatRuns.sealedControl} end`,
            sealedLaunch: sql`case when ${unlaunched} then null else ${boatRuns.sealedLaunch} end`,
          })
          .where(eq(boatRuns.runId, runId))
          .returning(),
      );
      return fenced ?? (yield* Effect.fail(stale()));
    });
    return BoatRunLaunchRepo.of({
      bind: (runId, target) => boundary(bind(runId, target)),
      beginExchange: (target, exchange) => boundary(beginExchange(target, exchange)),
      sealControl: (runId, exchangeId, sealed) => boundary(sealControl(runId, exchangeId, sealed)),
      stage: (runId, admission) => boundary(stage(runId, admission)),
      isolate: (runId, isolation) => boundary(isolate(runId, isolation)),
      issueLaunch: (runId) => boundary(issueLaunch(runId)),
      acceptLaunch: (runId) => boundary(acceptLaunch(runId)),
      fence: (runId) => boundary(fence(runId)),
    });
  },
);

export const layer: Layer.Layer<BoatRunLaunchRepo, never, SealantDB> = Layer.effect(
  BoatRunLaunchRepo,
  make,
);
