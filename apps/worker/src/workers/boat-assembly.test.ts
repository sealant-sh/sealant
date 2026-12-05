/**
 * The keyed map of each Boat account's image catalogs: one wallet's catalog is built once and
 * shared while it is used, released once it sat idle, and built again by the next caller after a
 * build that failed.
 */
import { describe, expect, it } from "@effect/vitest";
import type { CredentialCipherService } from "@sealant/credentials";
import { type DB, SealantDB } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import type { BoatAccountDirectory, BoatApi, BoatNativeCatalogOptions } from "@sealant/workspaces";
import { Duration, Effect, Exit, Layer } from "effect";
import { TestClock } from "effect/testing";

import { BoatAccounts } from "./boat/accounts/service.js";
import { BoatImageCatalogs, imageCatalog } from "./boat/owners.js";
import { BOAT_OWNERS_IDLE, type BoatSnapshotBuilderFactory } from "./boat/shared.js";

/** Nothing here builds an image: the builder is only handed to the catalog. */
const unused = async (): Promise<never> => {
  throw new Error("the Boat builder is not used by this test");
};
const builder: BoatNativeCatalogOptions["builder"] = {
  plan: unused,
  build: unused,
  findPublished: unused,
  remove: unused,
  cleanup: unused,
  journals: unused,
  reconcileBuild: unused,
};

/** A stored account that builds images here, whose builder factory records each catalog it makes. */
const settings = (makeBuilder: BoatSnapshotBuilderFactory) =>
  BoatAccounts.of({
    envAccount: undefined,
    gateway: undefined,
    stateDirectory: "/var/lib/sealant/boat",
    launches: true,
    allocationsOnly: false,
    credentialCipher: fakeService<CredentialCipherService>({}),
    defaultProvider: undefined,
    defaultKey: undefined,
    directory: fakeService<BoatAccountDirectory>({
      provider: (accountId) =>
        Effect.succeed(
          accountId === null
            ? undefined
            : {
                accountId,
                deploymentId: "deployment-1",
                builderOwner: "owner-1",
                api: fakeService<BoatApi>({}),
              },
        ),
    }),
    walletClient: () => fakeService<BoatApi>({}),
    makeBuilder,
    journalDirectory: (accountId) =>
      accountId === null ? undefined : `/var/lib/sealant/boat/boat-accounts/${accountId}`,
  });

/** The catalogs map over `makeBuilder`, on a database nothing here reads. */
const catalogsOver = (makeBuilder: BoatSnapshotBuilderFactory) =>
  BoatImageCatalogs.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(BoatAccounts, settings(makeBuilder)),
        Layer.succeed(SealantDB, fakeService<DB>({})),
      ),
    ),
  );

/** One use of a catalog, released at once: what one sweep or launch does. */
const use = (key: string) => Effect.provide(Effect.void, imageCatalog(key));

/** Account `account-1`'s catalog for no wallet, and for wallet `org-2`. */
const NO_WALLET = "account-1\u0000";
const ORG_WALLET = "account-1\u0000org-2";

describe("each account's image catalogs (BoatImageCatalogs)", () => {
  it.effect("builds one wallet's catalog once while it is used, and another wallet's apart", () => {
    const made: string[] = [];
    const makeBuilder: BoatSnapshotBuilderFactory = async (options) => {
      made.push(options.journalDirectory);
      return builder;
    };
    return Effect.gen(function* () {
      yield* use(NO_WALLET);
      yield* use(NO_WALLET);
      expect(made).toHaveLength(1);
      yield* use(ORG_WALLET);
      expect(made).toHaveLength(2);
    }).pipe(Effect.provide(catalogsOver(makeBuilder)));
  });

  it.effect(
    "keeps a catalog used within its idle time, and builds it again once it sat idle",
    () => {
      let made = 0;
      const makeBuilder: BoatSnapshotBuilderFactory = async () => {
        made += 1;
        return builder;
      };
      return Effect.gen(function* () {
        yield* use(NO_WALLET);
        yield* TestClock.adjust(Duration.subtract(BOAT_OWNERS_IDLE, Duration.seconds(1)));
        yield* use(NO_WALLET);
        expect(made).toBe(1);
        // Each use starts its idle time again: just short of it after the second use, it is kept.
        yield* TestClock.adjust(Duration.subtract(BOAT_OWNERS_IDLE, Duration.seconds(1)));
        yield* use(NO_WALLET);
        expect(made).toBe(1);
        yield* TestClock.adjust(Duration.sum(BOAT_OWNERS_IDLE, Duration.seconds(1)));
        yield* use(NO_WALLET);
        expect(made).toBe(2);
      }).pipe(Effect.provide(catalogsOver(makeBuilder)));
    },
  );

  it.effect("builds again for the next caller after a build that failed", () => {
    let attempts = 0;
    const makeBuilder: BoatSnapshotBuilderFactory = async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("the runtime bundle is not staged yet");
      return builder;
    };
    return Effect.gen(function* () {
      const first = yield* Effect.exit(use(NO_WALLET));
      expect(Exit.isFailure(first)).toBe(true);
      yield* use(NO_WALLET);
      expect(attempts).toBe(2);
    }).pipe(Effect.provide(catalogsOver(makeBuilder)));
  });

  it.effect("builds nothing for an account this worker builds no images for", () =>
    Effect.gen(function* () {
      // The install's own account has no provider in these settings.
      const exit = yield* Effect.exit(use("\u0000"));
      expect(exit).toMatchObject({ _tag: "Failure" });
    }).pipe(Effect.provide(catalogsOver(async () => builder))),
  );
});
