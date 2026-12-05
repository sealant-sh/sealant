/**
 * The wallet a stored account bills, through the routes, against the fake Boat (which keeps each
 * wallet's VMs and snapshots apart): a personal key is pinned at connect to the wallet it bills,
 * and the report lists the wallets it can bill; the pin changes without the key and never to none;
 * what the account made stays recorded in its wallet (nothing is deleted first, no workspace is
 * refused); a change is refused, with the counts, while something lives in the wallet it names; an
 * account connected before pins waits for the worker; a rotation must see each image where it was
 * made; and released clients still decode what changed.
 */
import { randomUUID } from "node:crypto";

import { beforeEach, describe, expect, layer } from "@effect/vitest";
import { CredentialCipher, type CredentialCipherService } from "@sealant/credentials";
import {
  BoatAccountRepo,
  BoatKeyProofRepo,
  BoatRunRepo,
  schema,
  SealantDB,
  user,
  workspaceAttempts,
  BoatAccountRepoLayer,
  BoatAccountRemovalRepoLayer,
  BoatWalletRepoLayer,
  BoatObjectWalletRepoLayer,
  BoatInstallRepoLayer,
  BoatAccountRemovalRepo,
  BoatWalletRepo,
  BoatObjectWalletRepo,
  BoatInstallRepo,
  BoatRunRepoLayer,
  BoatRunCreateRepo,
  BoatRunLaunchRepo,
  BoatRunDeletionRepo,
  BoatRunCreateRepoLayer,
  BoatRunLaunchRepoLayer,
  BoatRunDeletionRepoLayer,
  BoatKeyProofRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { seedBoatRun } from "@sealant/db/testing/boat-runs";
import { scopedSealantDB } from "@sealant/db/testing/handles";
import { supersedeNativePublication } from "@sealant/db/testing/native-publications";
import { workspaceJobTestDatabase } from "@sealant/db/testing/workspace-publications";
import { BoatSecret, HttpBoatApi } from "@sealant/workspaces";
import { FakeBoat } from "@sealant/workspaces/testing/fake-boat";
import { Effect, Exit, Layer, Redacted, Schema } from "effect";

import { TEST_CREDENTIALS_KEY, testApiEnv } from "../../config/api-env.fixture.js";
import type { ApiEnv } from "../../config/service.js";
import type { BoatKeyClients } from "../../services/boat-availability.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
/** Fixture keys only: the fake Boat accepts the account key; the install key is another. */
const ACCOUNT_KEY = "boat_live_fixture_wallet_key_0005";
/** A key of another person's Boat account (another fake Boat). */
const OTHER_KEY = "boat_live_fixture_other_key_0007";
const INSTALL_KEY = "boat_live_fixture_install_key_0006";
const SANDBOX_ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz";

let routes: typeof import("./boat-accounts.module.js");
let availability: typeof import("../../services/boat-availability.js");

const cipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};
const docker = async (args: readonly string[]) => ({
  code: 0,
  stdout: args[0] === "inspect" ? "192.0.10.5\n" : "running\n",
  stderr: "",
  timedOut: false,
});

/** A person's Boat account in two organizations, `acme` its active wallet. */
const TWO_ORGANIZATIONS = [
  { id: "usr_fake", name: "fake-owner", type: "personal", role: "owner", active: false },
  { id: "team_acme", name: "acme", type: "org", role: "admin", active: true },
  { id: "team_zeta", name: "zeta", type: "org", role: "member", active: false },
];

/** The snapshot name a seeded image carries. */
const imageName = (id: string) => `sealant-${id.slice(0, 8)}`;

describe.skipIf(DATABASE_URL === undefined)(
  "a Boat account's organization, after it is connected (Postgres, fake Boat)",
  { timeout: 60_000 },
  () => {
    const boat = new FakeBoat({
      runId: `wallet${randomUUID().slice(0, 6)}`,
      credential: ACCOUNT_KEY,
      network: "unit",
      baseImage: "unit-base",
      docker,
    });
    const other = new FakeBoat({
      runId: `other${randomUUID().slice(0, 6)}`,
      credential: OTHER_KEY,
      network: "unit",
      baseImage: "unit-base",
      docker,
    });
    const Fixture = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          routes = yield* Effect.promise(() => import("./boat-accounts.module.js"));
          availability = yield* Effect.promise(() => import("../../services/boat-availability.js"));
          yield* Effect.promise(() => Promise.all([boat.start(), other.start()]));
        }),
        () =>
          Effect.gen(function* () {
            yield* Effect.promise(() => Promise.all([boat.stop(), other.stop()]));
          }).pipe(Effect.orDie),
      ),
    ).pipe(Layer.provideMerge(SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""))));

    layer(Fixture, { excludeTestServices: true })((it) => {
      beforeEach(() => {
        boat.account = { orgs: TWO_ORGANIZATIONS, activeWallet: "team_acme" };
        boat.faults = {};
        boat.organizationHeaders.length = 0;
        boat.snapshots.clear();
        boat.sandboxes.clear();
      });

      type Services =
        | BoatAccountRepo
        | BoatAccountRemovalRepo
        | BoatWalletRepo
        | BoatObjectWalletRepo
        | BoatInstallRepo
        | BoatKeyProofRepo
        | BoatRunRepo
        | BoatRunCreateRepo
        | BoatRunLaunchRepo
        | BoatRunDeletionRepo
        | CredentialCipher
        | ApiEnv
        | SealantDB
        | BoatKeyClients;
      const run = <A, E>(effect: Effect.Effect<A, E, Services>) =>
        effect.pipe(
          Effect.provide(
            Layer.mergeAll(
              BoatAccountRepoLayer.layer,
              BoatAccountRemovalRepoLayer.layer,
              BoatWalletRepoLayer.layer,
              BoatObjectWalletRepoLayer.layer,
              BoatInstallRepoLayer.layer,
              BoatKeyProofRepoLayer.layer,
              BoatRunRepoLayer.layer,
              BoatRunCreateRepoLayer.layer,
              BoatRunLaunchRepoLayer.layer,
              BoatRunDeletionRepoLayer.layer,
            ).pipe(
              Layer.provideMerge(Layer.succeed(CredentialCipher, cipher)),
              Layer.provideMerge(testApiEnv({ SEALANT_CREDENTIALS_KEY: TEST_CREDENTIALS_KEY })),
            ),
          ),
          Effect.provideService(availability.BoatConfigured, true),
          Effect.provideService(availability.BoatDefaultKey, () => BoatSecret.parse(INSTALL_KEY)),
          Effect.provideService(availability.BoatKeyClients, (credential, options) =>
            HttpBoatApi.create({
              credential,
              baseUrl: credential.reveal() === OTHER_KEY ? other.baseUrl : boat.baseUrl,
              timeoutMs: 5_000,
              ...(options?.organization === undefined
                ? {}
                : { organization: options.organization }),
            }),
          ),
        );
      const refusal = <A, E>(effect: Effect.Effect<A, E, Services>) => run(Effect.flip(effect));
      const stored = (id: string) =>
        run(Effect.flatMap(BoatAccountRepo, (repo) => repo.get(id))).pipe(
          Effect.map((account) => {
            if (account === undefined) throw new Error("no account");
            return account;
          }),
        );
      const connect = (label: string) =>
        run(routes.createBoatAccount({ label, apiKey: ACCOUNT_KEY }));
      /** Where the fake's logs stand: every request, and every one that named a wallet. */
      const mark = () => ({
        sent: boat.events.filter((event) => event.kind === "api").length,
        named: boat.organizationHeaders.length,
      });
      /** Every request since `from` named `organization`; none lacked it. */
      const everyRequestNamed = (from: ReturnType<typeof mark>, organization: string) => {
        const sent = boat.events.filter((event) => event.kind === "api").length - from.sent;
        const named = boat.organizationHeaders.slice(from.named);
        expect(sent).toBeGreaterThan(0);
        expect(named).toHaveLength(sent);
        expect(new Set(named.map((each) => each.organization))).toEqual(new Set([organization]));
      };

      /** A run of the account whose VM Boat may hold: no absence committed. */
      const liveRun = (accountId: string) =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const account = yield* stored(accountId);
          const owner = `usr_${randomUUID()}`;
          const runId = randomUUID();
          const sandboxId = `bx_${Array.from(
            { length: 8 },
            () => SANDBOX_ID_ALPHABET[Math.floor(Math.random() * SANDBOX_ID_ALPHABET.length)],
          ).join("")}`;
          const seeded = yield* Effect.gen(function* () {
            yield* db
              .insert(user)
              .values({ id: owner, email: `${owner}@example.invalid`, name: "run" });
            yield* db.insert(workspaceAttempts).values({ id: runId, ownerUserId: owner });
            const target = yield* seedBoatRun(db, {
              runId,
              sandboxId,
              deploymentId: account.deploymentId,
              accountId,
            });
            yield* supersedeNativePublication(db, target.sourceId);
            return target;
          });
          return { runId, publicationId: seeded.sourceId };
        });
      /**
       * A saved image sealant built in the account, ready: what retention and removal delete. `wallet`:
       * the fake Boat holds it there too, as the wallet the account billed when it was saved.
       */
      const savedImage = (
        accountId: string,
        state: "ready" | "reserved" = "ready",
        wallet?: string,
        recorded: "known" | "unknown" | "unreachable" = "known",
      ) =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const account = yield* stored(accountId);
          const id = randomUUID();
          if (wallet !== undefined && recorded !== "unreachable")
            boat.seedSnapshot({ name: `sealant-${id.slice(0, 8)}`, wallet });
          yield* db.insert(schema.nativePublications).values({
            id,
            buildId: randomUUID(),
            keyHash: randomUUID(),
            keyPayload: {},
            deploymentId: account.deploymentId,
            scopeKind: "owner",
            scopeId: "seeded",
            recipeHash: "e".repeat(64),
            state,
            boatWalletState: recorded,
            ...(recorded === "known" ? { boatWallet: wallet ?? account.organization } : {}),
            ...(state === "ready"
              ? {
                  publication: { snapshot: { identity: { name: `sealant-${id.slice(0, 8)}` } } },
                  readyAt: new Date(),
                }
              : {}),
          });
          return id;
        });
      const reportLaunch = () =>
        run(
          Effect.flatMap(BoatInstallRepo, (repo) =>
            repo.reportLaunch({
              worker: `worker-${randomUUID()}`,
              launches: true,
              defaultAccount: true,
              resourceGateway: true,
              observedAt: new Date(),
            }),
          ),
        );

      it.effect(
        "pins a new personal key at connect to the wallet it bills, and lists the wallets it can bill",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Two organizations");
            expect(created).toMatchObject({
              organization: "team_acme",
              unreachable: null,
              report: {
                organization: "team_acme",
                keyKind: { observed: true, kind: "personal" },
                wallet: { observed: true, kind: "organization", organizationId: "team_acme" },
                wallets: {
                  observed: true,
                  choices: [
                    { id: "personal", kind: "personal", name: "fake-owner", active: false },
                    {
                      id: "team_acme",
                      kind: "organization",
                      name: "acme",
                      role: "admin",
                      active: true,
                    },
                    {
                      id: "team_zeta",
                      kind: "organization",
                      name: "zeta",
                      role: "member",
                      active: false,
                    },
                  ],
                },
                billing: { mode: "pinned", organization: "team_acme" },
              },
            });
            expect(yield* stored(created.boatAccountId)).toMatchObject({
              organization: "team_acme",
              keyKind: "personal",
            });
            // The owner switches the active wallet; the account still names its own on every request.
            boat.account = { ...boat.account, activeWallet: "personal" };
            const from = mark();
            const checked = yield* run(routes.checkBoatAccount(created.boatAccountId));
            everyRequestNamed(from, "team_acme");
            expect(checked.report?.wallet).toMatchObject({ organizationId: "team_acme" });
            // Named at connect, by name: kept as Boat's id.
            const named = yield* run(
              routes.createBoatAccount({
                label: "Named",
                apiKey: ACCOUNT_KEY,
                organization: "zeta",
              }),
            );
            expect(named.organization).toBe("team_zeta");
            // An organization's key has one wallet: no pin.
            boat.account = { ...boat.account, key: "organization", keyOrganization: "team_acme" };
            const organizationKey = yield* connect("Organization key");
            expect(organizationKey).toMatchObject({
              organization: null,
              report: { billing: { mode: "key-organization" } },
            });
          }),
      );

      it.effect(
        "refuses to connect a key without account.read, naming it: sealant could not see which wallet it bills",
        () =>
          Effect.gen(function* () {
            boat.account = {
              ...boat.account,
              key: {
                actions: [
                  "sandbox.create",
                  "sandbox.read",
                  "sandbox.stop",
                  "sandbox.resume",
                  "sandbox.delete",
                  "exec",
                  "file.write",
                  "host",
                  "snapshot.read",
                  "snapshot.write",
                ],
              },
            };
            const refused = yield* refusal(
              routes.createBoatAccount({ label: "No account.read", apiKey: ACCOUNT_KEY }),
            );
            expect(refused).toMatchObject({
              _tag: "BoatAccountKeyRefusedError",
              code: "boat-key-missing-permissions",
              missingPermissions: ["account.read"],
            });
            expect(refused.message).toContain("account.read");
            const label = `No account.read`;
            expect(
              (yield* run(routes.listBoatAccounts())).items.map((item) => item.label),
            ).not.toContain(label);
          }),
      );

      it.effect(
        "refuses a workspace in the install's own account while its worker reports it cannot launch there, naming account.read",
        () =>
          Effect.gen(function* () {
            const own = yield* scopedSealantDB(yield* workspaceJobTestDatabase(DATABASE_URL ?? ""));
            const inOwn = <A, E>(
              effect: Effect.Effect<
                A,
                E,
                | BoatAccountRepo
                | BoatAccountRemovalRepo
                | BoatWalletRepo
                | BoatObjectWalletRepo
                | BoatInstallRepo
                | SealantDB
              >,
            ) =>
              effect.pipe(
                Effect.provide(
                  Layer.mergeAll(
                    BoatAccountRepoLayer.layer,
                    BoatAccountRemovalRepoLayer.layer,
                    BoatWalletRepoLayer.layer,
                    BoatObjectWalletRepoLayer.layer,
                    BoatInstallRepoLayer.layer,
                  ).pipe(Layer.provideMerge(Layer.succeed(SealantDB, own))),
                  // Local on purpose: the block's memo map would hand back the repositories the
                  // other tests built over the shared database, not ones over this test's own.
                  { local: true },
                ),
                Effect.provideService(availability.BoatConfigured, true),
              );
            // What a worker with the install's key reports while sealant has not seen its wallet.
            yield* inOwn(
              Effect.flatMap(BoatInstallRepo, (repo) =>
                repo.reportLaunch({
                  worker: `worker-${randomUUID()}`,
                  launches: true,
                  defaultAccount: false,
                  resourceGateway: true,
                  observedAt: new Date(),
                }),
              ),
            );
            const refused = yield* inOwn(
              Effect.flip(
                availability.requireBoatAccount({ runtime: { resources: "none" } }, "boat"),
              ),
            );
            expect(refused).toMatchObject({
              _tag: "WorkspaceServiceUnavailableError",
              code: "boat-account-required",
            });
            expect(refused.message).toContain("account.read");
            expect(refused.message).toContain("SEALANT_BOAT_ORGANIZATION");
          }),
      );

      it.effect(
        "points the account at another wallet at once: images stay recorded where they were made, none deleted first, no workspace refused",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Moves");
            const id = created.boatAccountId;
            const image = yield* savedImage(id, "ready", "team_acme");
            const moved = yield* run(
              routes.setBoatAccountOrganization(id, { organization: "zeta" }),
            );
            expect(moved).toMatchObject({
              organization: "team_zeta",
              report: {
                organization: "team_zeta",
                billing: { mode: "pinned", organization: "team_zeta" },
              },
            });
            expect(yield* stored(id)).toMatchObject({ organization: "team_zeta", keyRevision: 2 });
            // The image is the old wallet's, recorded there, and still there: the worker removes it there.
            expect(boat.heldIn("team_acme").snapshots).toEqual([imageName(image)]);
            expect(
              yield* run(
                Effect.flatMap(BoatWalletRepo, (repo) => repo.imagesElsewhere({ accountId: id })),
              ),
            ).toEqual([{ publicationId: image, name: imageName(image), wallet: "team_acme" }]);
            // New workspaces are not refused, and every later request names the new wallet.
            yield* reportLaunch();
            yield* run(availability.requireBoatAccount({ runtime: { boatAccountId: id } }, "boat"));
            const from = mark();
            yield* run(routes.checkBoatAccount(id));
            everyRequestNamed(from, "team_zeta");
            // Back and forth needs no key either.
            const back = yield* run(
              routes.setBoatAccountOrganization(id, { organization: "team_acme" }),
            );
            expect(back.organization).toBe("team_acme");
            // Asking for the wallet it names is no change.
            expect(
              yield* run(routes.setBoatAccountOrganization(id, { organization: "acme" })),
            ).toMatchObject({ organization: "team_acme" });
            expect(yield* stored(id)).toMatchObject({ keyRevision: 3 });
          }),
      );

      it.effect(
        "changes the wallet while the account has a run, a build in flight and a full check, each kept in the wallet it was made in",
        () =>
          Effect.gen(function* () {
            const db = yield* SealantDB;
            const created = yield* connect("Busy");
            const id = created.boatAccountId;
            const live = yield* liveRun(id);
            const building = yield* savedImage(id, "reserved");
            const checkSnapshot = `sealant-key-proof-${randomUUID().slice(0, 8)}`;
            yield* db.insert(schema.boatKeyProofs).values({
              id: randomUUID(),
              account: id,
              createKey: randomUUID(),
              snapshotName: checkSnapshot,
              startedAt: new Date(),
              claimedUntil: new Date(Date.now() + 60_000),
              boatWallet: "team_acme",
              boatWalletState: "known",
            });
            // Nothing the account made waits on the change, and the change waits on nothing it made.
            expect(
              yield* run(routes.setBoatAccountOrganization(id, { organization: "zeta" })),
            ).toMatchObject({ organization: "team_zeta" });
            expect(yield* stored(id)).toMatchObject({ organization: "team_zeta", keyRevision: 2 });
            const wallets = yield* run(
              Effect.flatMap(BoatObjectWalletRepo, (repo) =>
                Effect.all([
                  repo.objectWallet({ accountId: id }, { run: live.runId }),
                  repo.objectWallet({ accountId: id }, { publication: building }),
                  repo.objectWallet({ accountId: id }, { snapshot: checkSnapshot }),
                ]),
              ),
            );
            const acme = { kind: "known", wallet: "team_acme" };
            // The run as the released build left it (wallet not known) stays so, until it is found.
            expect(wallets).toEqual([{ kind: "unknown" }, acme, acme]);
          }),
      );

      it.effect(
        "refuses no wallet, a wallet the key cannot bill, an organization's key and the install's own key",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Choices");
            const none = yield* refusal(
              routes.setBoatAccountOrganization(created.boatAccountId, { organization: null }),
            );
            expect(none).toMatchObject({ _tag: "BoatAccountBadRequestError" });
            expect(none.message).toContain("always names the wallet it bills");
            const notMine = yield* refusal(
              routes.setBoatAccountOrganization(created.boatAccountId, {
                organization: "team_other",
              }),
            );
            expect(notMine).toMatchObject({ _tag: "BoatAccountBadRequestError" });
            expect(notMine.message).toContain("personal, team_acme, team_zeta");

            boat.account = { ...boat.account, key: "organization", keyOrganization: "team_acme" };
            const organizationKey = yield* connect("Organization's");
            for (const organization of ["team_zeta", "team_acme"]) {
              const refused = yield* refusal(
                routes.setBoatAccountOrganization(organizationKey.boatAccountId, { organization }),
              );
              expect(refused).toMatchObject({ code: "boat-key-organization" });
              expect(refused.message).toContain("there is no wallet to choose");
            }

            const install = yield* refusal(
              routes.setBoatAccountOrganization("default", { organization: "team_acme" }),
            );
            expect(install).toMatchObject({ code: "boat-account-environment" });
            expect(install.message).toContain("SEALANT_BOAT_ORGANIZATION");
          }),
      );

      it.effect(
        "starts nothing new in an account connected before pins until it is pinned, with a sentence and codes released clients decode, and pins it on a rotation",
        () =>
          Effect.gen(function* () {
            const id = randomUUID();
            yield* run(
              Effect.flatMap(BoatAccountRepo, (repo) =>
                repo.create({
                  id,
                  label: "Legacy",
                  sealedKey: `sealed:${ACCOUNT_KEY}`,
                  keyId: "k-test",
                  keyKind: null,
                }),
              ),
            );
            const image = yield* savedImage(id, "ready", "personal", "unknown");
            // A full check would make a VM: refused, with what to do, in a code released clients decode.
            const proof = yield* refusal(routes.proveBoatAccount(id));
            expect(proof).toMatchObject({ code: "boat-account-in-use" });
            expect(proof.message).toContain("account.read");
            const released = Schema.Struct({
              _tag: Schema.Literal("BoatAccountConflictError"),
              message: Schema.String,
              code: Schema.Literals([
                "boat-account-in-use",
                "boat-key-cannot-see",
                "boat-account-removing",
                "boat-account-changed",
                "boat-account-environment",
                "boat-proof-running",
              ]),
            });
            expect(
              Exit.isSuccess(Schema.decodeUnknownExit(released)(JSON.parse(JSON.stringify(proof)))),
            ).toBe(true);
            // A workspace naming it is refused with a code, and a sentence that names no id.
            yield* reportLaunch();
            const create = yield* refusal(
              availability.requireBoatAccount({ runtime: { boatAccountId: id } }, "boat"),
            );
            expect(create).toMatchObject({
              _tag: "WorkspaceConflictError",
              code: "boat-account-wallet-unresolved",
              message: expect.not.stringContaining(id),
            });
            expect(create.message).toContain("account.read");
            const releasedWorkspace = Schema.Struct({
              _tag: Schema.Literal("WorkspaceConflictError"),
              message: Schema.String,
              code: Schema.optional(Schema.String),
            });
            expect(
              Exit.isSuccess(
                Schema.decodeUnknownExit(releasedWorkspace)(JSON.parse(JSON.stringify(create))),
              ),
            ).toBe(true);
            // A rotation to a key that shows its wallet pins it there, and finds the image on the way.
            // Boat reads it under every wallet, so it is recorded where the account now creates.
            // (sealant#641 recorded it in personal, on a fake that hid it from a request naming
            // team_acme.)
            const rotated = yield* run(routes.rotateBoatAccountKey(id, { apiKey: ACCOUNT_KEY }));
            expect(rotated).toMatchObject({ organization: "team_acme" });
            expect(yield* stored(id)).toMatchObject({
              organization: "team_acme",
              keyKind: "personal",
            });
            expect(
              yield* run(
                Effect.flatMap(BoatObjectWalletRepo, (repo) =>
                  repo.objectWallet({ accountId: id }, { publication: image }),
                ),
              ),
            ).toEqual({ kind: "known", wallet: "team_acme" });
            yield* run(availability.requireBoatAccount({ runtime: { boatAccountId: id } }, "boat"));
          }),
      );

      it.effect(
        "reports an image Boat has in none of the key's wallets, and lets it block nothing",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Lost image");
            const id = created.boatAccountId;
            const lost = yield* savedImage(id, "ready", undefined, "unreachable");
            const listed = yield* run(routes.listBoatAccounts());
            expect(listed.items.find((item) => item.boatAccountId === id)?.unreachable).toEqual({
              savedImages: [imageName(lost)],
            });
            const moved = yield* run(
              routes.setBoatAccountOrganization(id, { organization: "personal" }),
            );
            expect(moved).toMatchObject({
              organization: "personal",
              unreachable: { savedImages: [imageName(lost)] },
            });
            yield* reportLaunch();
            yield* run(availability.requireBoatAccount({ runtime: { boatAccountId: id } }, "boat"));
            // It gates no rotation: a rotation reads only what Boat may still hold.
            expect(
              yield* run(Effect.flatMap(BoatAccountRemovalRepo, (repo) => repo.heldImages(id))),
            ).toEqual([]);
            expect(
              yield* run(routes.rotateBoatAccountKey(id, { apiKey: ACCOUNT_KEY })),
            ).toMatchObject({
              unreachable: { savedImages: [imageName(lost)] },
            });
            // Never something to remove: not elsewhere, and it does not hold the account's removal.
            expect(
              yield* run(
                Effect.flatMap(BoatWalletRepo, (repo) => repo.imagesElsewhere({ accountId: id })),
              ),
            ).toEqual([]);
            expect(yield* run(routes.removeBoatAccount(id))).toMatchObject({ state: "removing" });
            expect(
              yield* run(Effect.flatMap(BoatAccountRemovalRepo, (repo) => repo.finishRemoval(id))),
            ).toBe("removed");
          }),
      );

      it.effect(
        "refuses a rotation to a key that cannot see an image where it was made, and records nothing removed",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Rotating");
            const id = created.boatAccountId;
            const image = yield* savedImage(id, "ready", "team_acme");
            // The account moved on; its image is still recorded, and held, in team_acme.
            yield* run(routes.setBoatAccountOrganization(id, { organization: "personal" }));
            const refused = yield* refusal(routes.rotateBoatAccountKey(id, { apiKey: OTHER_KEY }));
            expect(refused).toMatchObject({ code: "boat-key-cannot-see", unseen: 1 });
            expect(
              yield* run(Effect.flatMap(BoatAccountRemovalRepo, (repo) => repo.heldImages(id))),
            ).toEqual([{ name: imageName(image), wallet: "team_acme" }]);
            expect(boat.heldIn("team_acme").snapshots).toEqual([imageName(image)]);
            // The same person's key is read in the image's own wallet, and sees it.
            boat.account = { ...boat.account };
            const rotated = yield* run(routes.rotateBoatAccountKey(id, { apiKey: ACCOUNT_KEY }));
            expect(rotated.keyRotatedAt).not.toBeNull();
            expect(boat.organizationHeaders).toContainEqual({
              method: "GET",
              path: `/saved-snapshots/${imageName(image)}`,
              organization: "team_acme",
            });
          }),
      );

      it.effect(
        "keeps list() and the report decodable by the released contract (0.40.0-next.874)",
        () =>
          Effect.gen(function* () {
            const created = yield* connect("Released");
            yield* savedImage(created.boatAccountId, "ready", undefined, "unreachable");
            yield* run(
              routes.setBoatAccountOrganization(created.boatAccountId, {
                organization: "personal",
              }),
            );
            const listed = yield* run(routes.listBoatAccounts());
            const notObserved = Schema.Struct({
              observed: Schema.Literal(false),
              reason: Schema.Literals(["refused", "no-answer", "not-listed", "unreadable"]),
            });
            const fact = <F extends Schema.Struct.Fields>(fields: F) =>
              Schema.Union([
                Schema.Struct({ observed: Schema.Literal(true), ...fields }),
                notObserved,
              ]);
            const releasedReport = Schema.Struct({
              observedAt: Schema.String,
              organization: Schema.NullOr(Schema.String),
              identity: fact({
                accountStatus: Schema.Literals(["active", "suspended", "closed", "unknown"]),
              }),
              keyKind: fact({ kind: Schema.Literals(["personal", "organization"]) }),
              wallet: fact({
                kind: Schema.Literals(["personal", "organization"]),
                organizationId: Schema.optional(Schema.String),
              }),
              requiredPermissions: Schema.Array(Schema.String),
              permissions: fact({
                held: Schema.Array(Schema.String),
                missing: Schema.Array(Schema.String),
                limitedToSandboxes: Schema.Boolean,
              }),
              expiry: fact({ expiresAt: Schema.NullOr(Schema.String), expired: Schema.Boolean }),
              start: fact({
                canStart: Schema.Boolean,
                runningVms: Schema.Int,
                allowedVms: Schema.Int,
              }),
              snapshots: fact({ used: Schema.Int, included: Schema.Int }),
            });
            const released = Schema.Struct({
              items: Schema.Array(
                Schema.Struct({
                  boatAccountId: Schema.String.check(
                    Schema.isPattern(
                      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
                    ),
                  ),
                  label: Schema.String,
                  state: Schema.Literals(["active", "removing"]),
                  createdAt: Schema.String,
                  keyRotatedAt: Schema.NullOr(Schema.String),
                  organization: Schema.optional(Schema.NullOr(Schema.String)),
                  report: Schema.optional(Schema.NullOr(releasedReport)),
                }),
              ),
            });
            const wire: unknown = JSON.parse(JSON.stringify(listed));
            expect(Exit.isSuccess(Schema.decodeUnknownExit(released)(wire))).toBe(true);
            expect(
              listed.items.find((item) => item.boatAccountId === created.boatAccountId),
            ).toMatchObject({
              organization: "personal",
              unreachable: { savedImages: expect.any(Array) },
              report: { wallets: { observed: true }, billing: { mode: "pinned" } },
            });
          }),
      );
    });
  },
);
