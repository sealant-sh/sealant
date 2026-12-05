import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { it } from "@effect/vitest";
import {
  NativePublicationRepo,
  SealantDB,
  user,
  workspaceAttempts,
  type DB,
  type NativePublicationRepoService,
  NativePublicationRepoLayer,
  NativePublicationConsumerRepoLayer,
  NativePublicationRetentionRepoLayer,
  NativePublicationConsumerRepo,
  type NativePublicationConsumerRepoService,
  NativePublicationRetentionRepo,
  type NativePublicationRetentionRepoService,
  SealantDBLayer,
} from "@sealant/db";
import { runMigrations } from "@sealant/db/migrate";
import {
  expireNativeClaim,
  corruptNativePublication,
  corruptNativeKey,
  nativeConsumerRows,
  ageNativePublication,
} from "@sealant/db/testing/native-publications";
import {
  nativeArtifactConsumerSchema,
  nativeBuildOwnershipSchema,
  type NativePublicationKey,
} from "@sealant/validators";
import { Arbitrary, Effect, Layer, Logger, Redacted, Result, Schema } from "effect";
import { beforeAll, describe, expect } from "vitest";

import { BOAT_REFUSALS } from "../../../boat-harness/refusals.js";
import { boatFailureInMessage } from "../../runtime/boat/failure.js";
import { reopenBoatQuarantine } from "../../runtime/boat/key-refresh.js";
import { boatKeyRepos } from "../../runtime/boat/repo-runners.fixture.js";
import { nativeBuilderFixture } from "./builder.fixture.js";
import * as BoatNativeCatalogLayer from "./catalog/layer.js";
import {
  BoatNativeCatalog,
  NativeCatalogError,
  BoatNativeCatalogTarget,
  type BoatNativeCatalogService,
} from "./catalog/service.js";

const databaseUrl = process.env.SEALANT_BOAT_CATALOG_TEST_DATABASE_URL;
const enabled = databaseUrl !== undefined && process.env.SEALANT_BOAT_RUNTIME_BUNDLE !== undefined;
const infrastructure = SealantDBLayer.layerFromUrl(
  Redacted.make(databaseUrl ?? "postgresql://invalid:invalid@127.0.0.1:1/invalid"),
);
const TestLayer = Layer.mergeAll(
  NativePublicationRepoLayer.layer,
  NativePublicationConsumerRepoLayer.layer,
  NativePublicationRetentionRepoLayer.layer,
).pipe(Layer.provideMerge(infrastructure));
/** The three publication repositories as one handle, for tests that drive every step. */
type Publications = NativePublicationRepoService &
  NativePublicationConsumerRepoService &
  NativePublicationRetentionRepoService;
const test = <A, E>(run: (repo: Publications, db: DB) => Effect.Effect<A, E>) =>
  Effect.gen(function* () {
    const repo: Publications = {
      ...(yield* NativePublicationRepo),
      ...(yield* NativePublicationConsumerRepo),
      ...(yield* NativePublicationRetentionRepo),
    };
    const db = yield* SealantDB;
    return yield* run(repo, db);
  }).pipe(Effect.provide(TestLayer));

const seed = (db: DB) =>
  Effect.gen(function* () {
    const owner = `usr_stage2a_${randomUUID()}`;
    yield* db
      .insert(user)
      .values({ id: owner, email: `${owner}@example.invalid`, name: "stage2a" });
    return owner;
  });
const consumer = (db: DB, owner: string) =>
  Effect.gen(function* () {
    const runId = randomUUID();
    yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: owner });
    return Schema.decodeUnknownSync(nativeArtifactConsumerSchema)({
      runId,
      runtimeInstanceId: runId,
    });
  });
const prepare = (db: DB) =>
  Effect.gen(function* () {
    const owner = yield* seed(db);
    const fixture = yield* Effect.promise(() => nativeBuilderFixture("normal"));
    const plan = yield* Effect.promise(() => fixture.builder.plan(fixture.spec));
    if (!plan.ok) throw plan.error;
    const key: NativePublicationKey = {
      ...plan.value,
      deploymentId: "local-stage2a",
      scope: { kind: "owner", ownerUserId: owner },
    };
    return { ...fixture, owner, key };
  });
const published = (repo: Publications, db: DB) =>
  Effect.gen(function* () {
    const fixture = yield* prepare(db);
    const pin = yield* consumer(db, fixture.owner);
    const reservation = yield* repo.reserve(fixture.key, pin);
    const claim = yield* repo.claim(reservation.ownership.publicationId, "build", 60000);
    if (claim === undefined) throw new Error("missing build claim");
    const built = yield* Effect.promise(() =>
      fixture.builder.build({ spec: fixture.spec, ownership: reservation.ownership }),
    );
    if (!built.ok) throw built.error;
    const publication = {
      kind: "boat-native" as const,
      publicationId: reservation.ownership.publicationId,
      snapshot: built.value.artifact,
      evidence: built.value.evidence,
    };
    return { ...fixture, pin, reservation, claim, publication };
  });

const throughCatalog = <A, E>(
  db: DB,
  fixture: Pick<Awaited<ReturnType<typeof nativeBuilderFixture>>, "builder">,
  run: (catalog: BoatNativeCatalogService) => Effect.Effect<A, E>,
  deploymentId = "local-stage2a",
) =>
  Effect.gen(function* () {
    const catalog = yield* BoatNativeCatalog;
    return yield* run(catalog);
  }).pipe(
    Effect.provide(
      BoatNativeCatalogLayer.layer.pipe(
        Layer.provide([
          Layer.succeed(SealantDB, db),
          Layer.succeed(BoatNativeCatalogTarget, { builder: fixture.builder, deploymentId }),
        ]),
      ),
    ),
  );

// Every describe below writes to the catalog database, so it is migrated once, before any of them
// runs; a migration inside one describe left the ones above it on an empty database.
beforeAll(async () => {
  if (!enabled) return;
  if (
    databaseUrl === undefined ||
    !/^postgresql:\/\/stage2a:stage2a_fake_password@127\.0\.0\.1:\d+\/stage2a$/.test(databaseUrl)
  )
    throw new Error("explicit disposable loopback database required");
  const result = await runMigrations({
    databaseUrl,
    migrationsFolder: fileURLToPath(new URL("../../../../db/drizzle", import.meta.url)),
    log: () => undefined,
  });
  expect(result.applied).toBeDefined();
}, 90000);

describe.skipIf(!enabled)("a Boat refusal of a build's VM (SLNT-782 review)", () => {
  for (const { name, refusal, kind } of [
    { name: "no machine now", refusal: BOAT_REFUSALS["no-machine"], kind: "no-machine" },
    {
      name: "an upper-case Boat code",
      refusal: { status: 429, code: "IP_RATE_LIMIT_EXCEEDED", fields: { retryAfter: 30 } },
      kind: "rate-limited",
    },
  ] as const)
    it.live(`${name}: quarantined with its kind, rebuilt on the next launch`, () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          // Every create of the first build is refused (the builder tries three times); then Boat
          // has a machine again.
          const f = yield* Effect.promise(() =>
            nativeBuilderFixture("normal", { refuseCreate: { refusal, times: 3 } }),
          );
          const first = yield* consumer(db, owner);
          const second = yield* consumer(db, owner);
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
              const failed = yield* Effect.flip(catalog.acquire({ ...input, consumer: first }));
              expect(failed).toMatchObject({
                code: "mechanism-failed",
                detail: `native-boat-${kind}`,
                providerFailure: { operation: "create", boat: { kind, retryable: true } },
              });
              expect(boatFailureInMessage(failed.message)).toMatchObject({
                kind,
                code: refusal.code,
              });
              expect(f.refusedCreates()).toBe(3);
              const pin = (yield* nativeConsumerRows(db, first.runId))[0];
              if (pin === undefined) throw new Error("missing pin");
              expect(yield* repo.get(pin.publicationId)).toMatchObject({
                state: "quarantined",
                reason: `native-boat-${kind}`,
              });
              // The next launch spends the one fresh reservation, and Boat now answers.
              const rebuilt = yield* catalog.acquire({ ...input, consumer: second });
              expect(yield* repo.get(rebuilt.publicationId)).toMatchObject({
                state: "ready",
                buildAttempt: 2,
                replacesPublicationId: pin.publicationId,
              });
            }),
          );
        }),
      ),
    );

  it.live("a key Boat refused: not retried, quarantined, and the next launch reads why", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const owner = yield* seed(db);
        const f = yield* Effect.promise(() =>
          nativeBuilderFixture("normal", {
            refuseCreate: { refusal: BOAT_REFUSALS["key-expired"] },
          }),
        );
        const first = yield* consumer(db, owner);
        const second = yield* consumer(db, owner);
        yield* throughCatalog(db, f, (catalog) =>
          Effect.gen(function* () {
            const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
            const failed = yield* Effect.flip(catalog.acquire({ ...input, consumer: first }));
            expect(failed).toMatchObject({
              code: "mechanism-failed",
              // Its cleanup replays the create to find any VM, which Boat refuses too: the
              // cleanup stays pending, with the refusal's kind in its reason.
              detail: "native-cleanup-pending-boat-key-expired",
              providerFailure: { boat: { kind: "key-expired", code: "api_key_expired" } },
            });
            // The build's one create and its cleanup's replay; neither retried.
            expect(f.refusedCreates()).toBe(2);
            // No rebuild: only a person can fix the key. The launch says which kind.
            const blocked = yield* Effect.flip(catalog.acquire({ ...input, consumer: second }));
            expect(blocked).toMatchObject({
              code: "publication-quarantined",
              detail: "native-cleanup-pending-boat-key-expired",
            });
            expect(boatFailureInMessage(blocked.message)).toEqual({
              kind: "key-expired",
              retryable: false,
            });
            expect(f.refusedCreates()).toBe(2);
            const pin = (yield* nativeConsumerRows(db, second.runId))[0];
            if (pin === undefined) throw new Error("missing pin");
            expect((yield* repo.get(pin.publicationId))?.buildAttempt).toBe(1);
          }),
        );
      }),
    ),
  );
});

describe.skipIf(!enabled)("a quarantine a person fixed is built again (SLNT-783)", () => {
  it.live(
    "billing required at the first build; once the wallet is funded and the account re-checked, the next launch builds",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          // Boat refuses the build's create and its cleanup's replay: no wallet yet.
          const f = yield* Effect.promise(() =>
            nativeBuilderFixture("normal", {
              refuseCreate: { refusal: BOAT_REFUSALS["billing-required"], times: 2 },
            }),
          );
          const [first, second, third] = [
            yield* consumer(db, owner),
            yield* consumer(db, owner),
            yield* consumer(db, owner),
          ];
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
              yield* Effect.flip(catalog.acquire({ ...input, consumer: first }));
              const pin = (yield* nativeConsumerRows(db, first.runId))[0];
              if (pin === undefined) throw new Error("missing pin");
              expect(yield* repo.get(pin.publicationId)).toMatchObject({
                state: "quarantined",
                reason: "native-cleanup-pending-boat-billing-required",
              });
              // Unpaid, a launch reads the kind back and asks Boat for nothing.
              const blocked = yield* Effect.flip(catalog.acquire({ ...input, consumer: second }));
              expect(blocked).toMatchObject({ code: "publication-quarantined" });
              expect(boatFailureInMessage(blocked.message)).toMatchObject({
                kind: "billing-required",
              });
              expect(f.refusedCreates()).toBe(2);
              // A check that clears another cause (a free snapshot slot) does not reopen it.
              yield* Effect.promise(() =>
                Effect.runPromise(
                  reopenBoatQuarantine("local-stage2a", new Date(), [
                    "native-boat-snapshot-allowance-full",
                  ]).pipe(Effect.provide(boatKeyRepos(db))),
                ),
              );
              expect((yield* repo.get(pin.publicationId))?.reopenedAt).toBeNull();
              // The wallet is funded, and a check of the account says it can start: reopened.
              expect(
                yield* Effect.promise(() =>
                  Effect.runPromise(
                    reopenBoatQuarantine("local-stage2a", new Date(), [
                      "native-boat-billing-required",
                    ]).pipe(Effect.provide(boatKeyRepos(db))),
                  ),
                ),
              ).toBeGreaterThanOrEqual(1);
              expect((yield* repo.get(pin.publicationId))?.reopenedAt).toBeInstanceOf(Date);
              // A second check reopens nothing more: one rebuild per event, never a loop.
              expect(
                yield* Effect.promise(() =>
                  Effect.runPromise(
                    reopenBoatQuarantine("local-stage2a", new Date(), [
                      "native-boat-billing-required",
                    ]).pipe(Effect.provide(boatKeyRepos(db))),
                  ),
                ),
              ).toBe(0);
              // The sweep finishes the cleanup Boat refused; the reason is the plain kind now.
              yield* catalog.reconcile({ limit: 100 }).pipe(Effect.result);
              expect(yield* repo.get(pin.publicationId)).toMatchObject({
                state: "quarantined",
                reason: "native-boat-billing-required",
              });
              // The next launch builds, and its image is ready to start from.
              const rebuilt = yield* catalog.acquire({ ...input, consumer: third });
              expect(yield* repo.get(rebuilt.publicationId)).toMatchObject({
                state: "ready",
                buildAttempt: 2,
                replacesPublicationId: pin.publicationId,
              });
              expect(yield* repo.get(pin.publicationId)).toMatchObject({ state: "superseded" });
            }),
          );
        }),
      ),
  );

  it.live(
    "a reopened build whose cleanup Boat still refuses is not rebuilt, and asks Boat for no create",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          const f = yield* Effect.promise(() =>
            nativeBuilderFixture("normal", {
              refuseCreate: { refusal: BOAT_REFUSALS["key-expired"] },
            }),
          );
          const consumers = [
            yield* consumer(db, owner),
            yield* consumer(db, owner),
            yield* consumer(db, owner),
          ];
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
              yield* Effect.flip(catalog.acquire({ ...input, consumer: consumers[0]! }));
              const pin = (yield* nativeConsumerRows(db, consumers[0]!.runId))[0];
              if (pin === undefined) throw new Error("missing pin");
              // Its cleanup is still pending: reopened, but not replaced until the cleanup is done.
              yield* Effect.promise(() =>
                Effect.runPromise(
                  reopenBoatQuarantine("local-stage2a").pipe(Effect.provide(boatKeyRepos(db))),
                ),
              );
              expect((yield* repo.get(pin.publicationId))?.reopenedAt).toBeInstanceOf(Date);
              const refused = f.refusedCreates();
              const blocked = yield* Effect.flip(
                catalog.acquire({ ...input, consumer: consumers[1]! }),
              );
              expect(blocked).toMatchObject({ code: "publication-quarantined" });
              expect(f.refusedCreates()).toBe(refused);
              expect(yield* repo.get(pin.publicationId)).toMatchObject({ state: "quarantined" });
            }),
          );
        }),
      ),
  );
});

/** The warnings the catalog logs while `effect` runs, by message. */
const warnings = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const logged: string[] = [];
    const result = yield* effect.pipe(
      Effect.provide(
        Logger.layer([
          Logger.make(({ logLevel, message }) => {
            if (logLevel === "Warn")
              logged.push(Array.isArray(message) ? message.join(" ") : String(message));
          }),
        ]),
      ),
    );
    return { result, logged };
  });

describe.skipIf(!enabled)("a saved image Boat answers with another identity (SLNT-1347)", () => {
  /** A value Boat could answer for each identity field, unlike the one the fixture saved. */
  const changed = {
    name: "sealant-dev-boat-stream-changed",
    sourceSandboxId: "bx_3456789a",
    createdAt: "2020-01-01T00:00:00.000Z",
    snapshotId: "changed-provider-id",
  } as const;
  for (const field of ["name", "sourceSandboxId", "createdAt", "snapshotId"] as const)
    it.live(`${field} alone: reuse and recovery refuse it naming ${field} with both values`, () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          const f = yield* Effect.promise(() => nativeBuilderFixture("normal"));
          const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
          const { result, logged } = yield* warnings(
            throughCatalog(db, f, (catalog) =>
              Effect.gen(function* () {
                const image = yield* catalog.acquire({
                  ...input,
                  consumer: yield* consumer(db, owner),
                });
                const record = yield* repo.get(image.publicationId);
                if (record === undefined) throw new Error("missing publication");
                const identity = image.snapshot.identity;
                const differences = [
                  { field, recorded: identity[field] ?? null, boat: changed[field] },
                ];
                f.changeSnapshot(identity.name, field, changed[field]);
                // A launch's reuse check (`findPublished`) and the sweep's (`#recover`).
                for (const refused of [
                  yield* Effect.promise(() =>
                    f.builder.findPublished({ spec: f.spec, previous: image.snapshot }),
                  ),
                  yield* Effect.promise(() =>
                    f.builder.reconcileBuild(record.ownership, {
                      artifact: image.snapshot,
                      evidence: image.evidence,
                    }),
                  ),
                ]) {
                  if (refused.ok) throw new Error("Boat's changed snapshot was accepted");
                  expect(refused.error.code).toBe("native-snapshot-identity-mismatch");
                  expect(refused.error.identityMismatch).toEqual(differences);
                  expect(refused.error.message).toContain(JSON.stringify(differences));
                }
                // The next launch quarantines it as before, and its error carries the fields.
                const quarantined = yield* Effect.flip(
                  catalog.acquire({ ...input, consumer: yield* consumer(db, owner) }),
                );
                expect(quarantined).toMatchObject({
                  code: "publication-quarantined",
                  detail: "native-snapshot-identity-mismatch",
                });
                if (!(quarantined instanceof NativeCatalogError)) throw quarantined;
                expect(quarantined.identityMismatch).toEqual(differences);
                expect(quarantined.message).toContain(JSON.stringify(differences));
                expect(yield* repo.get(image.publicationId)).toMatchObject({
                  state: "quarantined",
                  reason: "native-snapshot-identity-mismatch",
                });
                return { id: image.publicationId, differences };
              }),
            ),
          );
          expect(logged).toEqual([
            `Boat image identity differs: publication ${result.id} quarantined (native-snapshot-identity-mismatch); differences ${JSON.stringify(result.differences)}`,
          ]);
        }),
      ),
    );

  it.live("the sweep quarantines it and logs the fields that differ", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const owner = yield* seed(db);
        const f = yield* Effect.promise(() => nativeBuilderFixture("normal"));
        const { result, logged } = yield* warnings(
          throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const image = yield* catalog.acquire({
                scope: { kind: "owner", ownerUserId: owner },
                spec: f.spec,
                consumer: yield* consumer(db, owner),
              });
              const record = yield* repo.get(image.publicationId);
              if (record === undefined) throw new Error("missing publication");
              f.changeSnapshot(image.snapshot.identity.name, "createdAt", changed.createdAt);
              for (let pass = 0; pass < 2; pass++)
                expect((yield* catalog.reconcile({ limit: 100 })).entries).toContainEqual({
                  id: record.ownership.buildId,
                  outcome: "obligation",
                  code: "native-snapshot-identity-mismatch",
                });
              expect(yield* repo.get(image.publicationId)).toMatchObject({
                state: "quarantined",
                reason: "native-snapshot-identity-mismatch",
              });
              return { id: image.publicationId, recorded: image.snapshot.identity.createdAt };
            }),
          ),
        );
        expect(logged).toEqual([
          `Boat image identity differs: publication ${result.id} quarantined (native-snapshot-identity-mismatch); differences ${JSON.stringify([{ field: "createdAt", recorded: result.recorded, boat: changed.createdAt }])}`,
        ]);
      }),
    ),
  );
});

describe.skipIf(!enabled)("a saved image Boat no longer has (SLNT-1347)", () => {
  it.live("the sweep quarantines it as missing, not as another identity, and logs it", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const owner = yield* seed(db);
        const f = yield* Effect.promise(() => nativeBuilderFixture("normal"));
        const { result, logged } = yield* warnings(
          throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const image = yield* catalog.acquire({
                scope: { kind: "owner", ownerUserId: owner },
                spec: f.spec,
                consumer: yield* consumer(db, owner),
              });
              const record = yield* repo.get(image.publicationId);
              if (record === undefined) throw new Error("missing publication");
              f.dropSnapshot(image.snapshot.identity.name);
              const recovered = yield* Effect.promise(() =>
                f.builder.reconcileBuild(record.ownership, {
                  artifact: image.snapshot,
                  evidence: image.evidence,
                }),
              );
              if (recovered.ok) throw new Error("a snapshot Boat lacks was recovered");
              expect(recovered.error.code).toBe("native-publication-missing");
              expect(recovered.error.identityMismatch).toBeUndefined();
              // Every pass checks it again; the line is logged at the first only.
              for (let pass = 0; pass < 2; pass++)
                expect((yield* catalog.reconcile({ limit: 100 })).entries).toContainEqual({
                  id: record.ownership.buildId,
                  outcome: "obligation",
                  code: "native-publication-missing",
                });
              expect(yield* repo.get(image.publicationId)).toMatchObject({
                state: "quarantined",
                reason: "native-publication-missing",
              });
              return image.publicationId;
            }),
          ),
        );
        expect(logged).toEqual([
          `Boat has no saved snapshot for image: publication ${result} quarantined (native-publication-missing)`,
        ]);
      }),
    ),
  );

  it.live("a launch quarantines it under the same reason and logs the same line", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const owner = yield* seed(db);
        const f = yield* Effect.promise(() => nativeBuilderFixture("normal"));
        const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
        const { result, logged } = yield* warnings(
          throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const image = yield* catalog.acquire({
                ...input,
                consumer: yield* consumer(db, owner),
              });
              f.dropSnapshot(image.snapshot.identity.name);
              expect(
                yield* Effect.flip(
                  catalog.acquire({ ...input, consumer: yield* consumer(db, owner) }),
                ),
              ).toMatchObject({
                code: "publication-quarantined",
                detail: "native-publication-missing",
              });
              expect(yield* repo.get(image.publicationId)).toMatchObject({
                state: "quarantined",
                reason: "native-publication-missing",
              });
              return image.publicationId;
            }),
          ),
        );
        expect(logged).toEqual([
          `Boat has no saved snapshot for image: publication ${result} quarantined (native-publication-missing)`,
        ]);
      }),
    ),
  );
});

describe.skipIf(!enabled)("native publication ownership in migrated disposable Postgres", () => {
  it.live(
    "replaces one failed build for a new consumer, preserves redelivery and refuses exhausted attempts",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          const f = yield* Effect.promise(() => nativeBuilderFixture("command-failed"));
          const first = yield* consumer(db, owner);
          const second = yield* consumer(db, owner);
          const third = yield* consumer(db, owner);
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
              const failed = yield* Effect.flip(catalog.acquire({ ...input, consumer: first }));
              expect(failed).toMatchObject({
                code: "mechanism-failed",
                detail: "native-guest-command-failed",
              });
              const oldPin = (yield* nativeConsumerRows(db, first.runId))[0];
              if (oldPin === undefined) throw new Error("missing original pin");
              const firstFailure = yield* repo.get(oldPin.publicationId);
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: firstFailure?.ownership.buildId,
                outcome: "skipped",
                code: "failed-build",
              });
              expect((yield* repo.get(oldPin.publicationId))?.reason).toBe(
                "native-guest-command-failed",
              );
              const before = f.mutations.length;
              expect(
                yield* Effect.flip(catalog.acquire({ ...input, consumer: first })),
              ).toMatchObject({ code: "publication-quarantined" });
              expect(f.mutations).toHaveLength(before);
              expect(
                yield* Effect.flip(catalog.acquire({ ...input, consumer: second })),
              ).toMatchObject({ code: "mechanism-failed", detail: "native-guest-command-failed" });
              const replacementPin = (yield* nativeConsumerRows(db, second.runId))[0];
              if (replacementPin === undefined) throw new Error("missing replacement pin");
              expect(replacementPin.publicationId).not.toBe(oldPin.publicationId);
              expect(yield* repo.get(oldPin.publicationId)).toMatchObject({
                state: "superseded",
                buildAttempt: 1,
                reason: "native-guest-command-failed",
              });
              expect(yield* repo.get(replacementPin.publicationId)).toMatchObject({
                state: "quarantined",
                buildAttempt: 2,
                replacesPublicationId: oldPin.publicationId,
              });
              const sweep = yield* catalog.reconcile({ limit: 20 });
              expect(sweep.entries).toContainEqual({
                id: firstFailure?.ownership.buildId,
                outcome: "skipped",
                code: "superseded",
              });
              expect((yield* repo.get(replacementPin.publicationId))?.reason).toBe(
                "native-guest-command-failed",
              );
              const spent = f.mutations.length;
              const refusal = yield* Effect.flip(catalog.acquire({ ...input, consumer: third }));
              expect(refusal).toMatchObject({
                code: "publication-build-attempts-exhausted",
                detail: "native-guest-command-failed",
              });
              expect(refusal.message).toContain("failed twice");
              expect(f.mutations).toHaveLength(spent);
              expect(
                yield* Effect.flip(catalog.acquire({ ...input, consumer: first })),
              ).toMatchObject({
                code: "publication-build-replaced",
                detail: "native-guest-command-failed",
              });
              expect(yield* nativeConsumerRows(db, first.runId)).toEqual([oldPin]);
            }),
          );
        }),
      ),
  );

  it.live(
    "recovers a legacy transport failure once and shares the replacement under concurrent acquires",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const original = yield* consumer(db, f.owner);
          const failed = yield* repo.reserve(f.key, original);
          const claim = yield* repo.claim(failed.ownership.publicationId, "build", 60000);
          if (claim === undefined) throw new Error("missing original claim");
          // Run 4 has this reason and no published snapshot. Migration defaults make it attempt one.
          yield* repo.quarantine(claim, "native-provider-transport_error");
          const pins = yield* Effect.all(Array.from({ length: 6 }, () => consumer(db, f.owner)));
          const reservations = yield* Effect.all(
            pins.map((pin) => repo.reserve(f.key, pin)),
            { concurrency: "unbounded" },
          );
          expect(new Set(reservations.map((r) => r.ownership.publicationId)).size).toBe(1);
          const next = reservations[0],
            pin = pins[0];
          if (next === undefined || pin === undefined) throw new Error("missing replacement");
          expect(next).toMatchObject({
            state: "reserved",
            buildAttempt: 2,
            replacesPublicationId: failed.ownership.publicationId,
          });
          expect(next.ownership.buildId).not.toBe(failed.ownership.buildId);
          expect(
            yield* repo.claim(failed.ownership.publicationId, "reconcile", 60000),
          ).toBeUndefined();
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const ready = yield* catalog.acquire({
                scope: f.key.scope,
                spec: f.spec,
                consumer: pin,
              });
              expect(ready.publicationId).toBe(next.ownership.publicationId);
              expect((yield* repo.get(ready.publicationId))?.state).toBe("ready");
              expect(f.mutations.filter((m) => m === "POST /api/v1/sandboxes")).toHaveLength(1);
              // A ready artifact rejected on a transport read is an integrity quarantine,
              // even when its reason is otherwise eligible for construction retry.
              yield* repo.rejectReady(ready, "native-provider-transport_error");
              const calls = f.mutations.length;
              expect(
                yield* Effect.flip(
                  catalog.acquire({
                    scope: f.key.scope,
                    spec: f.spec,
                    consumer: yield* consumer(db, f.owner),
                  }),
                ),
              ).toMatchObject({ code: "publication-quarantined" });
              expect(f.mutations).toHaveLength(calls);
              expect(yield* repo.get(failed.ownership.publicationId)).toMatchObject({
                state: "superseded",
                reason: "native-provider-transport_error",
              });
            }),
          );
        }),
      ),
  );

  it.live("repairs a legacy swept build cause from its exact journal before replacing it", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const owner = yield* seed(db);
        const f = yield* Effect.promise(() => nativeBuilderFixture("command-failed"));
        const original = yield* consumer(db, owner);
        yield* throughCatalog(db, f, (catalog) =>
          Effect.gen(function* () {
            const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
            expect(
              yield* Effect.flip(catalog.acquire({ ...input, consumer: original })),
            ).toMatchObject({ detail: "native-guest-command-failed" });
            const pin = (yield* nativeConsumerRows(db, original.runId))[0];
            if (pin === undefined) throw new Error("missing pin");
            const claim = yield* repo.claim(pin.publicationId, "reconcile", 60000);
            if (claim === undefined) throw new Error("missing claim");
            // Reproduce the old sweeper losing the original cause.
            yield* repo.quarantine(claim, "native-build-abandoned");
            const next = yield* consumer(db, owner);
            expect(yield* Effect.flip(catalog.acquire({ ...input, consumer: next }))).toMatchObject(
              { code: "mechanism-failed", detail: "native-guest-command-failed" },
            );
            expect(yield* repo.get(pin.publicationId)).toMatchObject({
              state: "superseded",
              reason: "native-guest-command-failed",
            });
            const replacement = (yield* nativeConsumerRows(db, next.runId))[0];
            expect(replacement?.publicationId).not.toBe(pin.publicationId);
            expect(f.mutations.filter((m) => m === "POST /api/v1/sandboxes")).toHaveLength(2);
          }),
        );
      }),
    ),
  );

  it.live(
    "keeps a legacy swept integrity failure closed after recovering its original journal cause",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const owner = yield* seed(db);
          const f = yield* Effect.promise(() => nativeBuilderFixture("agent-manifest-mismatch"));
          const original = yield* consumer(db, owner);
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: { kind: "owner" as const, ownerUserId: owner }, spec: f.spec };
              const failed = yield* Effect.flip(catalog.acquire({ ...input, consumer: original }));
              if (!(failed instanceof NativeCatalogError)) throw failed;
              const pin = (yield* nativeConsumerRows(db, original.runId))[0];
              if (pin === undefined) throw new Error("missing pin");
              const claim = yield* repo.claim(pin.publicationId, "reconcile", 60000);
              if (claim === undefined) throw new Error("missing claim");
              yield* repo.quarantine(claim, "native-build-abandoned");
              const calls = f.mutations.length,
                next = yield* consumer(db, owner);
              expect(
                yield* Effect.flip(catalog.acquire({ ...input, consumer: next })),
              ).toMatchObject({ code: "publication-quarantined", detail: failed.detail });
              expect(yield* repo.get(pin.publicationId)).toMatchObject({
                state: "quarantined",
                reason: failed.detail,
                buildAttempt: 1,
              });
              expect(yield* nativeConsumerRows(db, next.runId)).toEqual([]);
              expect(f.mutations).toHaveLength(calls);
            }),
          );
        }),
      ),
  );

  it.live("keeps integrity, unknown-journal and cleanup quarantine closed to new sessions", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const f = yield* prepare(db);
        for (const reason of [
          "native-publication-evidence-mismatch",
          "native-snapshot-identity-mismatch",
          "native-journal-missing",
          "native-cleanup-pending",
        ]) {
          const key = { ...f.key, deploymentId: reason };
          const original = yield* consumer(db, f.owner);
          const failed = yield* repo.reserve(key, original);
          const claim = yield* repo.claim(failed.ownership.publicationId, "build", 60000);
          if (claim === undefined) throw new Error("missing claim");
          yield* repo.quarantine(claim, reason);
          const unchanged = yield* repo.reserve(key, yield* consumer(db, f.owner));
          expect(unchanged).toMatchObject({ state: "quarantined", buildAttempt: 1, reason });
          expect(unchanged.ownership).toEqual(failed.ownership);
        }
        expect(f.mutations).toEqual([]);
      }),
    ),
  );

  it.live("withdraws only the exact unused build and removes it through its journal", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const f = yield* published(repo, db);
        {
          const ready = yield* repo.publish(f.claim, f.publication);
          const withdraw = (ownership: typeof ready.ownership) =>
            throughCatalog(db, f, (catalog) => catalog.withdraw(ownership));
          expect(Result.isFailure(yield* Effect.result(withdraw(ready.ownership)))).toBe(true);
          yield* repo.release(f.pin, f.publication.publicationId);
          expect(yield* repo.retire(f.publication.publicationId)).toBeUndefined();
          expect(
            Result.isFailure(
              yield* Effect.result(withdraw({ ...ready.ownership, buildId: randomUUID() })),
            ),
          ).toBe(true);
          yield* repo.withdraw(ready.ownership);
          const held = yield* repo.claim(f.publication.publicationId, "remove", 60000);
          expect(held).toBeDefined();
          expect(Result.isFailure(yield* Effect.result(withdraw(ready.ownership)))).toBe(true);
          yield* expireNativeClaim(db, f.publication.publicationId);
          yield* withdraw(ready.ownership);
          expect((yield* repo.get(f.publication.publicationId))?.state).toBe("removed");
          yield* withdraw(ready.ownership);
        }
      }),
    ),
  );
  it.live(
    "coalesces concurrent same-scope reservations and separates owner/resource-domain/deployment scope",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const pins = yield* Effect.forEach(Array.from({ length: 12 }), () =>
            consumer(db, f.owner),
          );
          const rows = yield* Effect.all(
            pins.map((pin) => repo.reserve(f.key, pin)),
            { concurrency: "unbounded" },
          );
          expect(new Set(rows.map((row) => row.ownership.publicationId)).size).toBe(1);
          expect(new Set(rows.map((row) => row.ownership.buildId)).size).toBe(1);
          const next = yield* consumer(db, f.owner);
          const separate = yield* repo.reserve(
            { ...f.key, scope: { kind: "resource-domain", domainId: `rdm:${randomUUID()}` } },
            next,
          );
          expect(separate.ownership.publicationId).not.toBe(rows[0]?.ownership.publicationId);
          const elsewhere = yield* repo.reserve(
            { ...f.key, deploymentId: "another-deployment" },
            yield* consumer(db, f.owner),
          );
          expect(elsewhere.ownership.publicationId).not.toBe(rows[0]?.ownership.publicationId);
        }),
      ),
  );

  it.live(
    "preserves exact consumer bindings through repeated acquisition and canonical release",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const pin = yield* consumer(db, f.owner);
          const first = yield* repo.reserve(f.key, pin);
          expect((yield* repo.reserve(f.key, pin)).ownership).toEqual(first.ownership);
          expect(
            yield* Effect.flip(repo.reserve({ ...f.key, deploymentId: "elsewhere" }, pin)),
          ).toMatchObject({ code: "consumer-conflict" });
          yield* repo.markConsumer(pin, first.ownership.publicationId, "retained");
          yield* repo.release(pin, first.ownership.publicationId);
          yield* repo.release(pin, first.ownership.publicationId);
          expect(yield* Effect.flip(repo.reserve(f.key, pin))).toMatchObject({
            code: "consumer-released",
          });
          expect(yield* nativeConsumerRows(db, pin.runId)).toMatchObject([
            { state: "released", publicationId: first.ownership.publicationId },
          ]);
        }),
      ),
  );

  it.live(
    "fences stale completion and adopts the exact published journal after a lost DB success",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* published(repo, db);
          yield* expireNativeClaim(db, f.publication.publicationId);
          const next = yield* repo.claim(f.publication.publicationId, "reconcile", 60000);
          if (next === undefined) throw new Error("missing reconcile claim");
          expect(yield* Effect.flip(repo.publish(f.claim, f.publication))).toMatchObject({
            code: "stale-claim",
          });
          yield* repo.quarantine(next, "verification-pending");
          expect(yield* Effect.flip(repo.publish(next, f.publication))).toMatchObject({
            code: "stale-claim",
          });
          const fresh = yield* repo.claim(f.publication.publicationId, "reconcile", 60000);
          if (fresh === undefined) throw new Error("missing adoption claim");
          const recovered = yield* Effect.promise(() =>
            f.builder.reconcileBuild(f.reservation.ownership),
          );
          expect(recovered).toMatchObject({
            ok: true,
            value: {
              kind: "published",
              artifact: f.publication.snapshot,
              evidence: f.publication.evidence,
            },
          });
          expect((yield* repo.publish(fresh, f.publication)).state).toBe("ready");
          expect((yield* repo.reserve(f.key, f.pin)).publication).toEqual(f.publication);
          expect(f.posts()).toBe(1);
        }),
      ),
  );

  it.live("rejects malformed serialized keys and publication/receipt bindings on reads", () =>
    test((repo, db) =>
      Effect.gen(function* () {
        const f = yield* published(repo, db);
        yield* repo.publish(f.claim, f.publication);
        yield* corruptNativePublication(db, f.publication.publicationId, {
          ...f.publication,
          evidence: { ...f.publication.evidence, assetsHash: "0".repeat(64) },
        });
        expect(yield* Effect.flip(repo.get(f.publication.publicationId))).toMatchObject({
          code: "malformed-state",
        });
        yield* corruptNativeKey(db, f.publication.publicationId);
        expect(yield* Effect.flip(repo.get(f.publication.publicationId))).toMatchObject({
          code: "malformed-state",
        });
      }),
    ),
  );
  it.live(
    "keeps wanted, recently used and pinned (retained/unknown too) images, then fences pin versus retirement",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const entries: Array<{
            id: string;
            pin: typeof nativeArtifactConsumerSchema.Type;
          }> = [];
          for (let index = 0; index < 12; index++) {
            const spec = {
              ...f.spec,
              lifecycle: {
                ...f.spec.lifecycle,
                setup: [{ run: `echo stage2a-${index}`, shell: "bash" as const }],
              },
            };
            const plan = yield* Effect.promise(() => f.builder.plan(spec));
            if (!plan.ok) throw plan.error;
            const pin = yield* consumer(db, f.owner);
            const reservation = yield* repo.reserve({ ...f.key, ...plan.value }, pin);
            const id = reservation.ownership.publicationId;
            const claim = yield* repo.claim(id, "build", 60000);
            if (claim === undefined) throw new Error("missing claim");
            const built = yield* Effect.promise(() =>
              f.builder.build({ spec, ownership: reservation.ownership }),
            );
            if (!built.ok) throw built.error;
            yield* repo.publish(claim, {
              kind: "boat-native",
              publicationId: id,
              snapshot: built.value.artifact,
              evidence: built.value.evidence,
            });
            yield* repo.release(pin, id);
            entries.push({ id, pin });
          }
          const oldest = entries[0];
          const other = entries[1];
          const newest = entries.at(-1);
          if (!oldest || !other || !newest) throw new Error("missing fixtures");
          yield* ageNativePublication(db, oldest.id);
          yield* ageNativePublication(db, other.id);
          yield* ageNativePublication(db, newest.id);
          const newestRecord = yield* repo.get(newest.id);
          if (!newestRecord) throw new Error("missing publication");
          // The worker's clock, injected: a day on, nothing has used any of these since.
          const later = { wanted: [], unusedSince: new Date(Date.now() + 86_400_000) };
          // Without a policy a ready image is never retired; a wanted one is kept whatever its age.
          expect(yield* repo.retire(newest.id)).toBeUndefined();
          expect(
            yield* repo.retire(newest.id, { ...later, wanted: [newestRecord.ownership.key] }),
          ).toBeUndefined();
          // Released a moment ago: used since an hour back, so kept.
          expect(
            yield* repo.retire(other.id, {
              wanted: [],
              unusedSince: new Date(Date.now() - 3_600_000),
            }),
          ).toBeUndefined();
          const record = yield* repo.get(oldest.id);
          if (!record) throw new Error("missing publication");
          const retained = yield* consumer(db, f.owner);
          const unresolved = yield* consumer(db, f.owner);
          yield* repo.reserve(record.ownership.key, retained);
          yield* repo.reserve(record.ownership.key, unresolved);
          yield* repo.markConsumer(retained, oldest.id, "retained");
          yield* repo.markConsumer(unresolved, oldest.id, "unknown");
          expect(yield* repo.retire(oldest.id, later)).toBeUndefined();
          yield* repo.release(retained, oldest.id);
          expect(yield* repo.retire(oldest.id, later)).toBeUndefined();
          yield* repo.release(unresolved, oldest.id);
          const racer = yield* consumer(db, f.owner);
          const [pinResult, retired] = yield* Effect.all(
            [
              Effect.result(repo.reserve(record.ownership.key, racer)),
              repo.retire(oldest.id, later),
            ],
            { concurrency: "unbounded" },
          );
          if (retired === undefined) {
            expect(Result.isSuccess(pinResult)).toBe(true);
            yield* repo.release(racer, oldest.id);
          } else {
            expect(Result.isFailure(pinResult)).toBe(true);
            expect(retired.state).toBe("retiring");
          }
          const retiring = yield* repo.retire(oldest.id, later);
          expect(retiring?.state).toBe("retiring");
          // A removal under way is resumed without a policy.
          expect((yield* repo.retire(oldest.id))?.state).toBe("retiring");
          expect(
            yield* Effect.flip(repo.reserve(record.ownership.key, yield* consumer(db, f.owner))),
          ).toMatchObject({ code: "publication-removing" });
          const removal = yield* repo.claim(oldest.id, "remove", 60000);
          if (!removal || retiring?.publication === null || retiring?.publication === undefined)
            throw new Error("missing removal claim");
          const artifact = retiring.publication.snapshot;
          const removed = yield* Effect.promise(() => f.builder.remove(artifact));
          expect(removed).toEqual({ ok: true, value: "deleted" });
          yield* repo.removed(removal);
          expect((yield* repo.get(oldest.id))?.state).toBe("removed");
          expect(
            f.mutations.filter((entry) => entry.startsWith("DELETE /api/v1/saved-snapshots/")),
          ).toEqual([
            `DELETE /api/v1/saved-snapshots/${retiring.publication.snapshot.identity.name}`,
          ]);
        }),
      ),
    30000,
  );

  it.live(
    "acquires one publication concurrently through the catalog and preserves exact pins on retry",
    () =>
      test((_repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const pins = yield* Effect.forEach(Array.from({ length: 8 }), () =>
            consumer(db, f.owner),
          );
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = (pin: (typeof pins)[number]) => ({
                scope: f.key.scope,
                spec: f.spec,
                consumer: pin,
              });
              const results = yield* Effect.all(
                pins.map((pin) => Effect.result(catalog.acquire(input(pin)))),
                { concurrency: "unbounded" },
              );
              for (const result of results) {
                if (Result.isFailure(result))
                  expect(result.failure).toMatchObject({ code: "publication-pending" });
              }
              const acquired = yield* Effect.forEach(pins, (pin) => catalog.acquire(input(pin)));
              expect(new Set(acquired.map((entry) => entry.publicationId)).size).toBe(1);
              const first = acquired[0];
              if (first === undefined) throw new Error("missing publication");
              for (const entry of acquired) expect(entry).toEqual(first);
              expect(f.posts()).toBe(1);
              for (const pin of pins)
                expect(yield* nativeConsumerRows(db, pin.runId)).toEqual([
                  { state: "pending", publicationId: first.publicationId },
                ]);
              const other = yield* catalog.acquire({
                ...input(yield* consumer(db, f.owner)),
                scope: { kind: "resource-domain", domainId: `rdm:${randomUUID()}` },
              });
              expect(other.publicationId).not.toBe(first.publicationId);
              expect(f.posts()).toBe(2);
              const pin = pins[0];
              if (pin === undefined) throw new Error("missing pin");
              yield* catalog.markConsumer(pin, first.publicationId, "retained");
              expect(yield* catalog.acquire(input(pin))).toEqual(first);
              expect(yield* nativeConsumerRows(db, pin.runId)).toEqual([
                { state: "retained", publicationId: first.publicationId },
              ]);
              yield* catalog.release(pin, first.publicationId);
              yield* catalog.release(pin, first.publicationId);
              expect(yield* Effect.flip(catalog.acquire(input(pin)))).toMatchObject({
                code: "consumer-released",
              });
            }),
          );
        }),
      ),
  );

  it.live(
    "skips an active claim, then adopts a crash after journal publication without installing or saving again",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* published(repo, db);
          const mutations = [...f.mutations];
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: f.reservation.ownership.buildId,
                outcome: "skipped",
                code: "active-claim",
              });
              yield* expireNativeClaim(db, f.publication.publicationId);
              const unlock = yield* Effect.promise(() =>
                f.holdAttempt(f.reservation.ownership.buildId),
              );
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: f.reservation.ownership.buildId,
                outcome: "skipped",
                code: "active-attempt",
              });
              expect((yield* repo.get(f.publication.publicationId))?.claim).toBeNull();
              yield* Effect.promise(unlock);
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: f.reservation.ownership.buildId,
                outcome: "updated",
                code: "adopted",
              });
              expect(
                yield* catalog.acquire({ scope: f.key.scope, spec: f.spec, consumer: f.pin }),
              ).toEqual(f.publication);
              expect(f.posts()).toBe(1);
              expect(f.mutations).toEqual(mutations);
              expect(yield* Effect.flip(repo.publish(f.claim, f.publication))).toMatchObject({
                code: "stale-claim",
              });
            }),
          );
        }),
      ),
  );

  it.live(
    "retries acquisition after a lost catalog commit by adopting the stable builder journal",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* published(repo, db);
          yield* expireNativeClaim(db, f.publication.publicationId);
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              expect(
                yield* catalog.acquire({ scope: f.key.scope, spec: f.spec, consumer: f.pin }),
              ).toEqual(f.publication);
              expect(f.posts()).toBe(1);
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: f.reservation.ownership.buildId,
                outcome: "skipped",
                code: "verified",
              });
            }),
          );
        }),
      ),
  );
  it.live(
    "keeps a started reservation with a missing journal quarantined without allocating again",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const pin = yield* consumer(db, f.owner);
          const record = yield* repo.reserve(f.key, pin);
          const id = record.ownership.publicationId;
          expect(yield* repo.claim(id, "build", 60000)).toBeDefined();
          yield* expireNativeClaim(db, id);
          expect(yield* repo.claim(id, "build", 60000)).toBeUndefined();
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: f.key.scope, spec: f.spec, consumer: pin };
              expect(yield* Effect.flip(catalog.acquire(input))).toMatchObject({
                code: "mechanism-failed",
                detail: "native-journal-missing",
              });
              expect(yield* Effect.flip(catalog.acquire(input))).toMatchObject({
                code: "publication-quarantined",
                detail: "native-journal-missing",
              });
              expect((yield* repo.get(id))?.state).toBe("quarantined");
              expect(f.mutations).toEqual([]);
            }),
          );
        }),
      ),
  );

  it.live(
    "quarantines disagreement with private evidence and keeps unowned journals as obligations",
    () =>
      test((_repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const pin = yield* consumer(db, f.owner);
          yield* throughCatalog(db, f, (catalog) =>
            Effect.gen(function* () {
              const input = { scope: f.key.scope, spec: f.spec, consumer: pin };
              const ready = yield* catalog.acquire(input);
              yield* corruptNativePublication(db, ready.publicationId, {
                ...ready,
                evidence: { ...ready.evidence, daemonRecovery: "unknown" },
              });
              expect(yield* Effect.flip(catalog.acquire(input))).toMatchObject({
                code: "publication-quarantined",
                detail: "native-publication-evidence-mismatch",
              });
              const orphan = yield* Effect.promise(() => f.builder.build({ spec: f.spec }));
              if (!orphan.ok) throw orphan.error;
              const report = yield* catalog.reconcile({ limit: 20 });
              expect(report.entries).toContainEqual({
                id: orphan.value.artifact.build,
                outcome: "obligation",
                code: "native-journal-ownership-unresolved",
              });
              expect(report.entries).toContainEqual({
                id: ready.snapshot.build,
                outcome: "obligation",
                code: "native-publication-evidence-mismatch",
              });
              expect(
                f.mutations.filter((entry) => entry.startsWith("DELETE /api/v1/saved-snapshots/")),
              ).toEqual([]);
              const path = join(f.root, ready.snapshot.build + ".json");
              const journal = yield* Effect.promise(async () => {
                const contents: unknown = JSON.parse(await readFile(path, "utf8"));
                return Schema.decodeUnknownSync(
                  Schema.StructWithRest(Schema.Struct({ ownership: nativeBuildOwnershipSchema }), [
                    Schema.Record(Schema.String, Schema.Unknown),
                  ]),
                )(contents);
              });
              yield* Effect.promise(() =>
                writeFile(path, JSON.stringify({ ...journal, phase: "running" })),
              );
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: ready.snapshot.build,
                outcome: "obligation",
                code: "native-artifact-not-owned",
              });
              expect(
                f.mutations.filter((entry) => entry.startsWith("DELETE /api/v1/saved-snapshots/")),
              ).toEqual([]);
              yield* Effect.promise(() =>
                writeFile(
                  path,
                  JSON.stringify({
                    ...journal,
                    ownership: { ...journal.ownership, publicationId: randomUUID() },
                  }),
                ),
              );
              expect((yield* catalog.reconcile({ limit: 20 })).entries).toContainEqual({
                id: ready.snapshot.build,
                outcome: "obligation",
                code: "native-journal-ownership-unresolved",
              });
            }),
          );
        }),
      ),
  );

  it.live(
    "reaps only unpinned native publications and retries uncertain removal without resurrection",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          // Its own deployment: a retention pass reads every image of its account.
          const deploymentId = `local-reap-${randomUUID().slice(0, 8)}`;
          const prepared = yield* prepare(db);
          const f = { ...prepared, key: { ...prepared.key, deploymentId } };
          // The worker's clock, injected: `kept` reads every image as used since; `unused`, a
          // day on, reads none as used. No workspace starts here, so none is wanted.
          const kept = { stoppedSince: new Date(0), unusedSince: new Date(0) };
          const unused = {
            stoppedSince: new Date(0),
            unusedSince: new Date(Date.now() + 86_400_000),
          };
          yield* throughCatalog(
            db,
            f,
            (catalog) =>
              Effect.gen(function* () {
                const entries: Array<{ id: string }> = [];
                for (let index = 0; index < 12; index++) {
                  const spec = {
                    ...f.spec,
                    lifecycle: {
                      ...f.spec.lifecycle,
                      setup: [{ run: `echo catalog-${index}`, shell: "bash" as const }],
                    },
                  };
                  const pin = yield* consumer(db, f.owner);
                  const ready = yield* catalog.acquire({ scope: f.key.scope, spec, consumer: pin });
                  yield* catalog.release(pin, ready.publicationId);
                  entries.push({ id: ready.publicationId });
                }
                let after: string | undefined;
                const visited: string[] = [];
                do {
                  const page = yield* catalog.reap({
                    ...kept,
                    limit: 5,
                    ...(after === undefined ? {} : { after }),
                  });
                  expect(page.entries.length).toBeLessThanOrEqual(5);
                  visited.push(...page.entries.map((entry) => entry.id));
                  after = page.next;
                } while (after !== undefined);
                expect(visited.toSorted()).toEqual(entries.map((entry) => entry.id).toSorted());
                const oldest = entries[0],
                  other = entries[1];
                if (!oldest || !other) throw new Error("missing publications");
                yield* ageNativePublication(db, oldest.id);
                yield* ageNativePublication(db, other.id);
                const record = yield* repo.get(oldest.id);
                if (!record || record.publication === null) throw new Error("missing publication");
                const artifact = record.publication.snapshot;
                const recovery = yield* consumer(db, f.owner);
                yield* repo.reserve(record.ownership.key, recovery);
                yield* catalog.markConsumer(recovery, oldest.id, "retained");
                expect((yield* catalog.reap({ ...unused, limit: 200 })).entries).toContainEqual({
                  id: oldest.id,
                  outcome: "skipped",
                  code: "retained",
                });
                yield* catalog.markConsumer(recovery, oldest.id, "unknown");
                expect(
                  yield* repo.retire(oldest.id, { wanted: [], unusedSince: unused.unusedSince }),
                ).toBeUndefined();
                yield* catalog.release(recovery, oldest.id);
                f.failSnapshotRemoval();
                expect((yield* catalog.reap({ ...unused, limit: 200 })).entries).toContainEqual({
                  id: oldest.id,
                  outcome: "obligation",
                  // Boat answered 503: its kind, not a catch-all.
                  code: "native-boat-no-answer",
                });
                expect((yield* repo.get(oldest.id))?.state).toBe("quarantined");
                expect(yield* repo.claim(oldest.id, "reconcile", 60000)).toBeUndefined();
                expect(
                  yield* Effect.flip(
                    repo.reserve(record.ownership.key, yield* consumer(db, f.owner)),
                  ),
                ).toMatchObject({ code: "publication-removing" });
                expect((yield* catalog.reconcile({ limit: 100 })).entries).toContainEqual({
                  id: record.ownership.buildId,
                  outcome: "updated",
                  code: "removed",
                });
                expect((yield* repo.get(oldest.id))?.state).toBe("removed");
                f.replaceSnapshot(artifact.identity.name);
                expect(yield* Effect.promise(() => f.builder.remove(artifact))).toEqual({
                  ok: true,
                  value: "absent",
                });
                const deletions = f.mutations.filter((entry) =>
                  entry.startsWith("DELETE /api/v1/saved-snapshots/"),
                );
                expect(
                  deletions.filter((entry) => entry.endsWith(artifact.identity.name)),
                ).toHaveLength(2);
                expect(
                  deletions.every((entry) => entry.startsWith("DELETE /api/v1/saved-snapshots/")),
                ).toBe(true);
              }),
            deploymentId,
          );
        }),
      ),
    30000,
  );

  it.live(
    "preserves exact bindings and permanent release across generated state and retry sequences",
    () =>
      test((repo, db) =>
        Effect.gen(function* () {
          const f = yield* prepare(db);
          const commands = Arbitrary.array(
            Arbitrary.schema(
              Schema.Literals(["pending", "live", "retained", "unknown", "released"]),
            ),
            { minLength: 1, maxLength: 15 },
          );
          const result = yield* Arbitrary.checkEffect(
            commands,
            (states) =>
              Effect.gen(function* () {
                const pin = yield* consumer(db, f.owner);
                const reserved = yield* repo.reserve(f.key, pin);
                let released = false;
                for (const state of states) {
                  if (state === "released") {
                    yield* repo.release(pin, reserved.ownership.publicationId);
                    released = true;
                  } else if (!released) {
                    yield* repo.markConsumer(pin, reserved.ownership.publicationId, state);
                  } else {
                    expect(
                      yield* Effect.flip(
                        repo.markConsumer(pin, reserved.ownership.publicationId, state),
                      ),
                    ).toMatchObject({ code: "consumer-released" });
                  }
                  const replay = yield* Effect.result(
                    repo.reserve(
                      {
                        platform: f.key.platform,
                        assetsHash: f.key.assetsHash,
                        runtime: { ...f.key.runtime },
                        recipeHash: f.key.recipeHash,
                        scope: f.key.scope,
                        deploymentId: f.key.deploymentId,
                      },
                      pin,
                    ),
                  );
                  if (released)
                    expect(replay).toMatchObject({
                      _tag: "Failure",
                      failure: { code: "consumer-released" },
                    });
                  else {
                    if (Result.isFailure(replay)) return false;
                    expect(replay.success.ownership).toEqual(reserved.ownership);
                  }
                }
                return true;
              }),
            { runs: 24, size: 15, seed: "boat-stage2a-consumers" },
          );
          expect(Arbitrary.formatCheckFailure(result)).toBeUndefined();
          expect(result).toMatchObject({ _tag: "Passed", runs: 24 });
        }),
      ),
    30000,
  );
});
