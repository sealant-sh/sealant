/**
 * A stored account that names a Boat organization: the worker's client for it (the account
 * directory's) names the organization on every request, a VM create included, so billing never
 * follows the key's active wallet (SLNT-781). Against the fake Boat.
 */
import { randomUUID } from "node:crypto";

import { describe, expect, it } from "@effect/vitest";
import type { CredentialCipherService } from "@sealant/credentials";
import { BoatAccountRepo, SealantDB, BoatAccountRepoLayer } from "@sealant/db";
import { scopedSealantDB } from "@sealant/db/testing/handles";
import { workspaceJobTestDatabase } from "@sealant/db/testing/workspace-publications";
import { Effect, Layer } from "effect";

import { FakeBoat } from "../../../boat-harness/fake-boat.js";
import { BoatAccountDirectory } from "./accounts.js";
import { HttpBoatApi } from "./api.js";
import { boatAccountReposRunner } from "./repo-runners.fixture.js";

const databaseUrl = process.env.SEALANT_TEST_DATABASE_URL;
const KEY = "boat_live_fixture_pinned_key_0003";
const cipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

describe.skipIf(databaseUrl === undefined)("a stored account's organization", () => {
  it.live("is named on the worker's create for the account", () =>
    Effect.gen(function* () {
      const url = yield* workspaceJobTestDatabase(databaseUrl ?? "");
      const boat = new FakeBoat({
        runId: "orgpin01",
        credential: KEY,
        network: "unit",
        baseImage: "unit-base",
        docker: async (args) => ({
          code: 0,
          stdout: args[0] === "inspect" ? "192.0.10.5\n" : "running\n",
          stderr: "",
          timedOut: false,
        }),
      });
      yield* Effect.acquireRelease(
        Effect.promise(() => boat.start()),
        () => Effect.promise(() => boat.stop()),
      );
      const db = yield* scopedSealantDB(url);
      const id = randomUUID();
      yield* Effect.flatMap(BoatAccountRepo, (repo) =>
        repo.create({
          id,
          label: "Pinned",
          sealedKey: `sealed:${KEY}`,
          keyId: "k-test",
          organization: "team_acme",
          keyKind: "personal",
        }),
      ).pipe(
        Effect.provide(
          BoatAccountRepoLayer.layer.pipe(Layer.provide(Layer.succeed(SealantDB, db))),
        ),
      );
      const directory = new BoatAccountDirectory({
        run: boatAccountReposRunner(db),
        cipher,
        clientFor: (credential, options) =>
          HttpBoatApi.create({
            credential,
            baseUrl: boat.baseUrl,
            ...(options?.organization === undefined ? {} : { organization: options.organization }),
          }),
      });
      // The directory and the provider's API are Promise APIs.
      const provider = yield* Effect.promise(() => directory.provider(id));
      if (provider === undefined) throw new Error("no provider");
      const created = yield* Effect.promise(() =>
        provider.api.create({
          idempotencyKey: randomUUID(),
          marker: randomUUID(),
          purpose: "native-build",
          lifetime: { kind: "bounded" },
          requestVersion: 2,
        }),
      );
      expect(created.ok).toBe(true);
      expect(boat.organizationHeaders).toEqual([
        { method: "POST", path: "/sandboxes", organization: "team_acme" },
      ]);
    }),
  );
});
