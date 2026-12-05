import { randomUUID } from "node:crypto";

import { NATIVE_REOPEN_BOAT_FAILURES } from "@sealant/validators";
import { and, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { Effect, Layer } from "effect";

import { SealantDB } from "../../../client/service.js";
import { boatInstall, boatKeyReports, boatLaunchReports } from "../../../schema/boat-accounts.js";
import { nativePublications } from "../../../schema/native-publications.js";
import {
  BoatAccountStoreError,
  type BoatKeyReportRecord,
  type BoatLaunchReportRecord,
  boundary,
} from "../shared.js";
import { BoatInstallRepo } from "./service.js";

export const make: Effect.Effect<BoatInstallRepo["Service"], never, SealantDB> = Effect.gen(
  function* () {
    const db = yield* SealantDB;

    const saveReport = Effect.fnUntraced(function* (input: BoatKeyReportRecord) {
      yield* db
        .insert(boatKeyReports)
        .values({ account: input.account, report: input.report, observedAt: input.observedAt })
        .onConflictDoUpdate({
          target: boatKeyReports.account,
          set: { report: input.report, observedAt: input.observedAt },
        });
    });

    const reports = Effect.fnUntraced(function* () {
      const rows = yield* db.select().from(boatKeyReports);
      return new Map(rows.map((row) => [row.account, row]));
    });

    const installDeployment = Effect.fnUntraced(function* (preferred: string | undefined) {
      const [row] = yield* db
        .insert(boatInstall)
        .values({ id: "install", deploymentId: preferred ?? `sealant-install-${randomUUID()}` })
        .onConflictDoUpdate({
          target: boatInstall.id,
          set: { deploymentId: sql`coalesce(${boatInstall.deploymentId}, excluded.deployment_id)` },
        })
        .returning({ value: boatInstall.deploymentId });
      if (row?.value == null)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
      return row.value;
    });

    const installBuilderOwner = Effect.fnUntraced(function* (preferred: string | undefined) {
      const [row] = yield* db
        .insert(boatInstall)
        .values({ id: "install", builderOwner: preferred ?? randomUUID() })
        .onConflictDoUpdate({
          target: boatInstall.id,
          set: { builderOwner: sql`coalesce(${boatInstall.builderOwner}, excluded.builder_owner)` },
        })
        .returning({ value: boatInstall.builderOwner });
      if (row?.value == null)
        return yield* Effect.fail(new BoatAccountStoreError({ code: "unavailable" }));
      return row.value;
    });

    const reportLaunch = Effect.fnUntraced(function* (
      input: Omit<BoatLaunchReportRecord, "observedAt"> & { readonly observedAt?: Date },
    ) {
      const values = {
        launches: input.launches,
        defaultAccount: input.defaultAccount,
        resourceGateway: input.resourceGateway,
        observedAt: input.observedAt ?? sql`now()`,
      };
      yield* db
        .insert(boatLaunchReports)
        .values({ worker: input.worker, ...values })
        .onConflictDoUpdate({ target: boatLaunchReports.worker, set: values });
      yield* db
        .delete(boatLaunchReports)
        .where(lt(boatLaunchReports.observedAt, sql`now() - interval '1 day'`));
    });

    const launchReports = Effect.fnUntraced(function* (withinMs: number) {
      const rows = yield* db
        .select()
        .from(boatLaunchReports)
        .where(
          gte(
            boatLaunchReports.observedAt,
            sql`now() - (${Math.max(0, Math.round(withinMs))} * interval '1 millisecond')`,
          ),
        )
        .orderBy(sql`${boatLaunchReports.observedAt} desc`);
      return rows.map(
        (row): BoatLaunchReportRecord => ({
          worker: row.worker,
          launches: row.launches,
          defaultAccount: row.defaultAccount,
          resourceGateway: row.resourceGateway,
          observedAt: row.observedAt,
        }),
      );
    });

    const reopenQuarantined = Effect.fnUntraced(function* (input: {
      readonly deploymentId: string;
      readonly at: Date;
      readonly reasons?: readonly (typeof NATIVE_REOPEN_BOAT_FAILURES)[number][];
    }) {
      const reasons = input.reasons ?? NATIVE_REOPEN_BOAT_FAILURES;
      if (reasons.length === 0) return 0;
      const rows = yield* db
        .update(nativePublications)
        .set({ reopenedAt: input.at })
        .where(
          and(
            eq(nativePublications.deploymentId, input.deploymentId),
            eq(nativePublications.state, "quarantined"),
            isNull(nativePublications.publication),
            isNull(nativePublications.claimToken),
            isNull(nativePublications.reopenedAt),
            // A build whose cleanup is still pending for the same cause is marked too: once its
            // sweep finishes the cleanup, the reason is the plain kind and the next launch builds.
            inArray(nativePublications.reason, [
              ...reasons,
              ...reasons.map(
                (reason) => `native-cleanup-pending-${reason.slice("native-".length)}`,
              ),
            ]),
          ),
        )
        .returning({ id: nativePublications.id });
      return rows.length;
    });
    return BoatInstallRepo.of({
      reopenQuarantined: (input) => boundary(reopenQuarantined(input)),
      installDeployment: (preferred) => boundary(installDeployment(preferred)),
      installBuilderOwner: (preferred) => boundary(installBuilderOwner(preferred)),
      reportLaunch: (input) => boundary(reportLaunch(input)),
      launchReports: (withinMs) => boundary(launchReports(withinMs)),
      saveReport: (input) => boundary(saveReport(input)),
      reports: () => boundary(reports()),
    });
  },
);

export const layer: Layer.Layer<BoatInstallRepo, never, SealantDB> = Layer.effect(
  BoatInstallRepo,
  make,
);
