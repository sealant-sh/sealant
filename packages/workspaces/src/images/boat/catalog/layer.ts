import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  NativePublicationRepo,
  type NativeRetentionPolicy,
  type SealantDB,
  NativePublicationRepoLayer,
  NativePublicationConsumerRepoLayer,
  NativePublicationRetentionRepoLayer,
  NativePublicationConsumerRepo,
  NativePublicationRetentionRepo,
} from "@sealant/db";
import {
  boatLaunchSupport,
  newWorkspaceSchema,
  nativeImageScopeSchema,
  nativeBuildRetryReasonSchema,
  nativePublicationKeySchema,
  type NativeBuildOwnership,
  type NativeCatalogRecord,
  type NativePublication,
  type NativePublicationKey,
} from "@sealant/validators";
import { Effect, Layer, Result, Schema } from "effect";

import { type NativeIdentityMismatch } from "../command-diagnostics.js";
import type { NativeResult } from "../runtime-bundle.js";
import {
  BoatNativeCatalog,
  type BoatNativeCatalogService,
  BoatNativeCatalogTarget,
  type NativeAcquireInput,
  NativeCatalogError,
  type NativeCatalogFailure,
  type NativeCatalogSweep,
} from "./service.js";

const claimMs = 30 * 60 * 1000;

/** Workspaces read per page, and pages at most, when retention reads what is still wanted. */
const startablePage = 500;

const startablePages = 40;

/** Plans kept per catalog, by spec: a plan is pure in its spec, the bundle and the assets. */
const plannedSpecs = 2000;

const mechanism = <A>(
  action: () => Promise<NativeResult<A>>,
  id?: string,
): Effect.Effect<A, NativeCatalogError> =>
  Effect.tryPromise({
    try: action,
    catch: () =>
      new NativeCatalogError({
        code: "mechanism-failed",
        publicationId: id,
        detail: "native-local-io-failed",
      }),
  }).pipe(
    Effect.flatMap((result) =>
      result.ok
        ? Effect.succeed(result.value)
        : Effect.fail(
            new NativeCatalogError({
              code: "mechanism-failed",
              publicationId: id,
              detail: result.error.code,
              commandFailure: result.error.commandFailure,
              providerFailure: result.error.providerFailure,
              identityMismatch: result.error.identityMismatch,
            }),
          ),
    ),
  );

const publication = (
  ownership: NativeBuildOwnership,
  built: {
    readonly artifact: NativePublication["snapshot"];
    readonly evidence: NativePublication["evidence"];
  },
): NativePublication => ({
  kind: "boat-native",
  publicationId: ownership.publicationId,
  snapshot: built.artifact,
  evidence: built.evidence,
});

/**
 * Whether a workspace's next launch can be a Boat one, and so look up an image here. Every create
 * has an image scope whatever its runtime: a workspace whose launch resolved to another runtime,
 * one that asks for another runtime and has not launched yet, and one whose spec Boat refuses (a
 * custom base image, host directories, Arch, Fedora) never looks a Boat image up, and is never
 * planned. An `auto` spec Boat can run counts even where the install's default is Docker: its key
 * matches no Boat image unless that spec also launched on Boat.
 */
const startsOnBoat = (spec: NativeAcquireInput["spec"], adapter: string | null) =>
  (adapter === null
    ? spec.target.runtime.family === "boat" || spec.target.runtime.family === "auto"
    : adapter === "boat") && boatLaunchSupport(spec).supported;

const failureCode = (error: NativeCatalogFailure) =>
  error instanceof NativeCatalogError ? (error.detail ?? error.code) : error.code;

const identityMismatchOf = (error: NativeCatalogFailure) =>
  error instanceof NativeCatalogError ? error.identityMismatch : undefined;

/**
 * The worker's log line for an image quarantined over what Boat answered for its saved snapshot
 * (SLNT-1347): a snapshot that is not the one sealant saved, with the fields that differ and both
 * values, or no snapshot of that name at all (another client deleted it). Nothing for other reasons.
 */
const logQuarantine = (id: string, reason: string, identity: NativeIdentityMismatch | undefined) =>
  identity !== undefined
    ? Effect.logWarning(
        `Boat image identity differs: publication ${id} quarantined (${reason}); differences ${JSON.stringify(identity)}`,
      )
    : reason === "native-publication-missing"
      ? Effect.logWarning(
          `Boat has no saved snapshot for image: publication ${id} quarantined (${reason})`,
        )
      : Effect.void;

export const make: Effect.Effect<
  BoatNativeCatalog["Service"],
  never,
  | NativePublicationRepo
  | NativePublicationConsumerRepo
  | NativePublicationRetentionRepo
  | BoatNativeCatalogTarget
> = Effect.gen(function* () {
  const repo = yield* NativePublicationRepo;
  const consumers = yield* NativePublicationConsumerRepo;
  const retention = yield* NativePublicationRetentionRepo;
  const options = yield* BoatNativeCatalogTarget;
  const builder = options.builder;
  /** Whether the publication is recorded in the wallet this catalog's builder names. */
  const wallet = options.wallet;
  const inThisWallet = (id: string) =>
    wallet === undefined
      ? Effect.succeed(true)
      : repo
          .wallet(id)
          .pipe(
            Effect.map((recorded) =>
              typeof wallet === "object" && wallet !== null
                ? id === wallet.build && recorded?.state === "unknown"
                : recorded?.state === "known" && recorded.wallet === wallet,
            ),
          );
  const acquire = Effect.fn("sealant.native_image.acquire")(function* (input: NativeAcquireInput) {
    const plan = yield* mechanism(() => builder.plan(input.spec));
    const key = yield* Effect.try({
      try: () =>
        Schema.decodeUnknownSync(nativePublicationKeySchema)({
          ...plan,
          deploymentId: options.deploymentId,
          scope: input.scope,
        }),
      catch: () => new NativeCatalogError({ code: "invalid-input" }),
    });
    const legacy = yield* repo.getActive(key);
    if (
      legacy?.state === "quarantined" &&
      legacy.publication === null &&
      legacy.reason === "native-build-abandoned"
    ) {
      // Older sweeps replaced the build cause with "abandoned". Recover the cause
      // from the exact private journal before pinning this new consumer.
      const repaired = yield* Effect.result(reconcileRecord(legacy.ownership));
      if (Result.isFailure(repaired)) {
        if (
          !(repaired.failure instanceof NativeCatalogError) ||
          repaired.failure.code !== "publication-quarantined" ||
          !Result.isSuccess(
            Schema.decodeUnknownResult(nativeBuildRetryReasonSchema)(repaired.failure.detail),
          )
        )
          return yield* Effect.fail(repaired.failure);
      } else if (repaired.success === "active-claim" || repaired.success === "active-attempt") {
        return yield* Effect.fail(
          new NativeCatalogError({
            code: "publication-pending",
            publicationId: legacy.ownership.publicationId,
          }),
        );
      }
    }
    // An image being removed (retention, a withdrawal) is waited for like a build in progress:
    // the build job tries again, and once the removal is recorded the next reserve builds anew.
    const record = yield* repo.reserve(key, input.consumer).pipe(
      Effect.catchIf(
        (error) => error.code === "publication-removing",
        () =>
          Effect.fail(
            new NativeCatalogError({
              code: "publication-pending",
              detail: "native-publication-removing",
            }),
          ),
      ),
    );
    const id = record.ownership.publicationId;
    // The account's wallet changed between this catalog's opening and the reservation: the
    // build or the image is the new wallet's, and a catalog that names it does it next time.
    if (!(yield* inThisWallet(id)))
      return yield* Effect.fail(
        new NativeCatalogError({ code: "publication-pending", publicationId: id }),
      );
    if (record.state === "ready") {
      const checked = yield* Effect.result(
        mechanism(
          () =>
            builder.findPublished({
              spec: input.spec,
              previous: record.publication.snapshot,
              evidence: record.publication.evidence,
            }),
          id,
        ),
      );
      if (Result.isFailure(checked) || checked.success === null) {
        const reason = Result.isFailure(checked)
          ? failureCode(checked.failure)
          : "native-publication-missing";
        const identity = Result.isFailure(checked)
          ? identityMismatchOf(checked.failure)
          : undefined;
        yield* repo.rejectReady(record.publication, reason);
        yield* logQuarantine(id, reason, identity);
        return yield* Effect.fail(
          new NativeCatalogError({
            code: "publication-quarantined",
            publicationId: id,
            detail: reason,
            identityMismatch: identity,
          }),
        );
      }
      return record.publication;
    }
    if (record.state === "superseded")
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-build-replaced",
          publicationId: id,
          detail: record.reason ?? undefined,
        }),
      );
    if (
      record.state === "quarantined" &&
      record.publication === null &&
      record.buildAttempt === 2 &&
      Result.isSuccess(Schema.decodeUnknownResult(nativeBuildRetryReasonSchema)(record.reason))
    )
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-build-attempts-exhausted",
          publicationId: id,
          detail: record.reason ?? undefined,
        }),
      );
    if (record.state === "quarantined")
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-quarantined",
          publicationId: id,
          detail: record.reason ?? undefined,
        }),
      );
    if (record.state !== "reserved" && record.state !== "building")
      return yield* Effect.fail(
        new NativeCatalogError({ code: "publication-pending", publicationId: id }),
      );
    const fresh = record.state === "reserved";
    const claim = yield* repo.claim(id, fresh ? "build" : "reconcile", claimMs);
    if (claim === undefined)
      return yield* Effect.fail(
        new NativeCatalogError({ code: "publication-pending", publicationId: id }),
      );
    const work: Effect.Effect<
      {
        readonly artifact: NativePublication["snapshot"];
        readonly evidence: NativePublication["evidence"];
      },
      NativeCatalogError
    > = fresh
      ? mechanism(() => builder.build({ spec: input.spec, ownership: record.ownership }), id)
      : mechanism(() => builder.reconcileBuild(record.ownership), id).pipe(
          Effect.flatMap((recovered) =>
            recovered.kind === "published"
              ? Effect.succeed(recovered)
              : Effect.fail(
                  new NativeCatalogError({
                    code: "mechanism-failed",
                    publicationId: id,
                    detail:
                      recovered.kind === "missing"
                        ? "native-journal-missing"
                        : (recovered.failureCode ?? "native-build-abandoned"),
                  }),
                ),
          ),
        );
    const built = yield* Effect.result(work);
    if (Result.isFailure(built)) {
      if (built.failure.detail === "native-attempt-busy") {
        yield* repo.releaseClaim(claim);
        return yield* Effect.fail(
          new NativeCatalogError({ code: "publication-pending", publicationId: id }),
        );
      }
      yield* repo.quarantine(claim, failureCode(built.failure));
      yield* logQuarantine(id, failureCode(built.failure), built.failure.identityMismatch);
      return yield* Effect.fail(built.failure);
    }
    const exact = publication(record.ownership, built.success);
    yield* repo.publish(claim, exact);
    return exact;
  });

  const remove = Effect.fn("sealant.native_image.remove")(function* (
    record: NativeCatalogRecord,
    policy?: NativeRetentionPolicy,
  ) {
    const id = record.ownership.publicationId;
    // An image recorded in another wallet is removed by a catalog that names that wallet.
    if (!(yield* inThisWallet(id))) return "retained";
    const retiring = yield* retention.retire(id, policy);
    if (retiring?.state !== "retiring") return "retained";
    const claim = yield* repo.claim(id, "remove", claimMs);
    if (claim === undefined) return "active-claim";
    const removed = yield* Effect.result(
      mechanism(() => builder.remove(retiring.publication.snapshot), id),
    );
    if (Result.isFailure(removed)) {
      if (removed.failure.detail === "native-attempt-busy") {
        yield* repo.releaseClaim(claim);
        return "active-attempt";
      }
      yield* repo.quarantine(claim, "native-removal-pending");
      return yield* Effect.fail(removed.failure);
    }
    yield* retention.removed(claim);
    return "removed";
  });
  const withdraw = Effect.fn("sealant.native_image.withdraw")(function* (
    ownership: NativeBuildOwnership,
  ) {
    if (ownership.key.deploymentId !== options.deploymentId)
      return yield* Effect.fail(new NativeCatalogError({ code: "invalid-input" }));
    const record = yield* retention.withdraw(ownership);
    if (record === undefined)
      return yield* Effect.fail(new NativeCatalogError({ code: "invalid-input" }));
    if (record.state === "removed") return;
    const result = yield* remove(record);
    if (result !== "removed")
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-pending",
          publicationId: ownership.publicationId,
        }),
      );
  });
  type Plan = Pick<NativePublicationKey, "recipeHash" | "runtime" | "assetsHash" | "platform">;
  const plans = new Map<string, Plan>();
  /** The keys a workspace that can still start in this account would look up, planned now. */
  const wantedKeys = Effect.fn("sealant.native_image.plan_wanted_keys")(function* (
    stoppedSince: Date,
  ) {
    const wanted: NativePublicationKey[] = [];
    let after: string | undefined;
    for (let page = 0; page < startablePages; page++) {
      const rows = yield* retention.startable({
        deploymentId: options.deploymentId,
        stoppedSince,
        limit: startablePage,
        ...(after === undefined ? {} : { after }),
      });
      for (const row of rows) {
        // A launch whose spec or scope no longer parses cannot start: its build job refuses it.
        const spec = Schema.decodeUnknownResult(newWorkspaceSchema)(row.spec);
        const scope = Schema.decodeUnknownResult(nativeImageScopeSchema)(row.scope);
        if (
          Result.isFailure(spec) ||
          Result.isFailure(scope) ||
          !startsOnBoat(spec.success, row.adapter)
        )
          continue;
        const id = createHash("sha256").update(JSON.stringify(row.spec)).digest("hex");
        let plan = plans.get(id);
        if (plan === undefined) {
          const parsed = spec.success;
          plan = yield* mechanism(() => builder.plan(parsed));
          if (plans.size >= plannedSpecs) plans.clear();
          plans.set(id, plan);
        }
        const key = Schema.decodeUnknownResult(nativePublicationKeySchema)({
          ...plan,
          deploymentId: options.deploymentId,
          scope: scope.success,
        });
        if (Result.isSuccess(key)) wanted.push(key.success);
      }
      if (rows.length < startablePage) return wanted;
      after = rows.at(-1)?.workspaceId;
    }
    // More workspaces than one pass reads: nothing is removed rather than something wanted.
    return yield* Effect.fail(
      new NativeCatalogError({ code: "mechanism-failed", detail: "native-retention-unbounded" }),
    );
  });
  const reap = Effect.fn("sealant.native_image.reap")(function* (
    input: Parameters<BoatNativeCatalogService["reap"]>[0],
  ) {
    const policy: NativeRetentionPolicy = {
      wanted: yield* wantedKeys(input.stoppedSince),
      unusedSince: input.unusedSince,
    };
    const records = yield* retention.images({
      deploymentId: options.deploymentId,
      limit: input.limit,
      ...(input.after === undefined ? {} : { after: input.after }),
    });
    const entries: Array<NativeCatalogSweep["entries"][number]> = [];
    for (const record of records) {
      const result = yield* Effect.result(remove(record, policy));
      entries.push(
        Result.isFailure(result)
          ? {
              id: record.ownership.publicationId,
              outcome: "obligation",
              code: failureCode(result.failure),
            }
          : {
              id: record.ownership.publicationId,
              outcome: result.success === "removed" ? "updated" : "skipped",
              code: result.success,
            },
      );
    }
    const next =
      records.length === input.limit ? records.at(-1)?.ownership.publicationId : undefined;
    return { entries, ...(next === undefined ? {} : { next }) };
  });

  const reconcileRecord = Effect.fn("sealant.native_image.reconcile_publication")(function* (
    ownership: NativeBuildOwnership,
  ) {
    const id = ownership.publicationId;
    const record = yield* repo.get(id);
    if (
      ownership.key.deploymentId !== options.deploymentId ||
      record === undefined ||
      !isDeepStrictEqual(record.ownership, ownership)
    )
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "mechanism-failed",
          publicationId: id,
          detail: "native-journal-ownership-unresolved",
        }),
      );
    if (record.state === "removed") return "removed";
    if (record.state === "superseded") return "superseded";
    // A ready or retiring image of another wallet is verified and removed by a catalog that
    // names that wallet; asked here, Boat would answer that it has none.
    if (!(yield* inThisWallet(id))) return "other-wallet";
    if (
      record.state === "quarantined" &&
      record.publication === null &&
      Result.isSuccess(Schema.decodeUnknownResult(nativeBuildRetryReasonSchema)(record.reason))
    )
      return "failed-build";
    if (
      record.state === "retiring" ||
      (record.state === "quarantined" && record.reason === "native-removal-pending")
    )
      return yield* remove(record);
    if (record.state === "ready") {
      const recovered = yield* Effect.result(
        mechanism(
          () =>
            builder.reconcileBuild(ownership, {
              artifact: record.publication.snapshot,
              evidence: record.publication.evidence,
            }),
          id,
        ),
      );
      if (Result.isFailure(recovered) && recovered.failure.detail === "native-attempt-busy")
        return "active-attempt";
      if (
        Result.isFailure(recovered) ||
        recovered.success.kind !== "published" ||
        !isDeepStrictEqual(publication(ownership, recovered.success), record.publication)
      ) {
        const reason = Result.isFailure(recovered)
          ? failureCode(recovered.failure)
          : "native-publication-evidence-mismatch";
        const identity = Result.isFailure(recovered)
          ? identityMismatchOf(recovered.failure)
          : undefined;
        yield* repo.rejectReady(record.publication, reason);
        yield* logQuarantine(id, reason, identity);
        return yield* Effect.fail(
          new NativeCatalogError({
            code: "publication-quarantined",
            publicationId: id,
            detail: reason,
            identityMismatch: identity,
          }),
        );
      }
      return "verified";
    }
    const claim = yield* repo.claim(id, "reconcile", claimMs);
    if (claim === undefined) return "active-claim";
    const recovered = yield* Effect.result(
      mechanism(
        () =>
          builder.reconcileBuild(
            ownership,
            record.publication === null
              ? undefined
              : { artifact: record.publication.snapshot, evidence: record.publication.evidence },
          ),
        id,
      ),
    );
    if (Result.isFailure(recovered)) {
      if (recovered.failure.detail === "native-attempt-busy") {
        yield* repo.releaseClaim(claim);
        return "active-attempt";
      }
      const reason = failureCode(recovered.failure);
      yield* repo.quarantine(claim, reason);
      // Every pass checks a quarantined image again: its line is logged once, when it is
      // quarantined or its reason changes, not every 30 seconds after.
      if (record.state !== "quarantined" || record.reason !== reason)
        yield* logQuarantine(id, reason, recovered.failure.identityMismatch);
      return yield* Effect.fail(recovered.failure);
    }
    if (recovered.success.kind !== "published") {
      const reason =
        recovered.success.kind === "missing"
          ? "native-journal-missing"
          : (recovered.success.failureCode ?? "native-build-abandoned");
      yield* repo.quarantine(claim, reason);
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-quarantined",
          publicationId: id,
          detail: reason,
        }),
      );
    }
    const exact = publication(ownership, recovered.success);
    if (record.publication !== null && !isDeepStrictEqual(record.publication, exact)) {
      yield* repo.quarantine(claim, "native-publication-evidence-mismatch");
      return yield* Effect.fail(
        new NativeCatalogError({
          code: "publication-quarantined",
          publicationId: id,
          detail: "native-publication-evidence-mismatch",
        }),
      );
    }
    yield* repo.publish(claim, exact);
    return "adopted";
  });
  const reconcile = Effect.fn("sealant.native_image.reconcile")(function* (
    input: Parameters<BoatNativeCatalogService["reconcile"]>[0],
  ) {
    const page = yield* mechanism(() => builder.journals(input));
    const entries: Array<NativeCatalogSweep["entries"][number]> = page.failures.map(
      ({ name, error }) => ({ id: name, outcome: "obligation", code: error.code }),
    );
    for (const entry of page.entries) {
      if (entry.ownership === undefined) {
        entries.push({
          id: entry.buildId,
          outcome: "obligation",
          code: "native-journal-ownership-unresolved",
        });
        continue;
      }
      const result = yield* Effect.result(reconcileRecord(entry.ownership));
      entries.push(
        Result.isFailure(result)
          ? { id: entry.buildId, outcome: "obligation", code: failureCode(result.failure) }
          : {
              id: entry.buildId,
              outcome:
                result.success === "adopted" || result.success === "removed"
                  ? "updated"
                  : "skipped",
              code: result.success,
            },
      );
    }
    return { entries, ...(page.next === undefined ? {} : { next: page.next }) };
  });
  const reconcilePublication = Effect.fnUntraced(function* (publicationId: string) {
    const record = yield* repo.get(publicationId);
    if (record === undefined) return undefined;
    return yield* reconcileRecord(record.ownership);
  });
  return BoatNativeCatalog.of({
    reconcilePublication,
    acquire,
    markConsumer: consumers.markConsumer,
    release: consumers.release,
    reap,
    withdraw,
    reconcile,
  });
});

export const layerNoDeps: Layer.Layer<
  BoatNativeCatalog,
  never,
  | NativePublicationRepo
  | NativePublicationConsumerRepo
  | NativePublicationRetentionRepo
  | BoatNativeCatalogTarget
> = Layer.effect(BoatNativeCatalog, make);

/**
 * Owns the repository implementation and leaves SQL infrastructure to the composition root. A
 * caller opening one catalog per target builds it with `Layer.fresh`, so no memo map hands one
 * target's catalog (and its repository) to another.
 */
export const layer: Layer.Layer<BoatNativeCatalog, never, SealantDB | BoatNativeCatalogTarget> =
  layerNoDeps.pipe(
    Layer.provide(
      Layer.mergeAll(
        NativePublicationRepoLayer.layer,
        NativePublicationConsumerRepoLayer.layer,
        NativePublicationRetentionRepoLayer.layer,
      ),
    ),
  );
