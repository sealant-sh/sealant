/**
 * The keep-fresh sweepers against a real, migrated Postgres: a login refreshes only from the
 * account as it stands once claimed, never from the row the sweep listed (a login rotated since is
 * left alone, or refreshed from its new token, so a spent refresh token never reaches the CLI); a
 * failure setting up the CLI's home still gives the claim back, and a pass that outlived its claim
 * leaves the next refresher's; and a refreshed copy a running
 * workspace missed is pushed again by the next sweep, though the login is fresh by then. Gated on
 * SEALANT_TEST_DATABASE_URL.
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, layer } from "@effect/vitest";
import {
  ANTIGRAVITY_TOKEN_REL_PATH,
  sha256Hex,
  type CredentialCipherService,
} from "@sealant/credentials";
import {
  type ConnectedAccount,
  ConnectedAccountRepo,
  CredentialPlacementRepo,
  SealantDB,
  user,
  WorkspaceCredentialHomeRepo,
  WorkspaceRuntimeInstanceRepo,
  type WorkspaceRuntimeInstanceRepoService,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountSyncRepo,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  SealantDBLayer,
} from "@sealant/db";
import { makeInMemoryCredentialHomes } from "@sealant/db/testing/credential-homes";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runtimeInstanceRow } from "@sealant/db/testing/rows";
import {
  type PushCredentialCopyInput,
  runtimeAdapterError,
  SealantRuntime,
} from "@sealant/workspaces";
import { Effect, Fiber, Layer, Redacted } from "effect";
import { TestClock } from "effect/testing";

import {
  refreshAntigravitySessionAccount,
  refreshAntigravitySessionCredentials,
} from "./refresh-antigravity-sessions.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const fakeCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type ControlChannel = NonNullable<PushCredentialCopyInput["controlChannel"]>;

const antigravityToken = (refreshToken: string, expiresAt: number) =>
  JSON.stringify({
    token: {
      access_token: `ya29.${refreshToken}`,
      refresh_token: refreshToken,
      expiry: new Date(expiresAt).toISOString(),
    },
  });

/** A reconnect, or another worker's refresh, storing a new login over `listed`. */
const rotate = (listed: ConnectedAccount, payload: object, expiresAt: number) =>
  Effect.gen(function* () {
    const plaintext = JSON.stringify(payload);
    const rotated = yield* (yield* ConnectedAccountSyncRepo).replacePayload({
      id: listed.id,
      expectedRevision: listed.credentialRevision,
      kind: listed.kind,
      encryptedPayload: `sealed:${plaintext}`,
      encryptionKeyId: "k-test",
      payloadSha256: sha256Hex(plaintext),
      metadata: { expiresAt },
    });
    expect(rotated).toBeDefined();
  });

const stored = (id: string) => Effect.flatMap(ConnectedAccountRepo, (repo) => repo.getById(id));

/**
 * A stand-in for `agy` at `cli`: it keeps the login it was handed in `handed`, and refreshes it to
 * `refreshed`, as `agy models` does to a token inside its refresh window.
 */
const fakeAgy = (refreshed: string) => {
  const dir = mkdtempSync(join(tmpdir(), "fake-agy-"));
  const cli = join(dir, "agy");
  const handed = join(dir, "handed.json");
  writeFileSync(
    cli,
    [
      "#!/bin/sh",
      `token="$HOME/${ANTIGRAVITY_TOKEN_REL_PATH}"`,
      `cp "$token" '${handed}'`,
      `printf '%s' '${refreshed}' > "$token"`,
      "",
    ].join("\n"),
  );
  chmodSync(cli, 0o755);
  return {
    cli,
    handed: () => (existsSync(handed) ? readFileSync(handed, "utf8") : undefined),
    remove: () => rmSync(dir, { recursive: true, force: true }),
  };
};

/** A running workspace that file-injected `accountId`, with no address a push could reach. */
const runningWith = (accountId: string) =>
  runtimeInstanceRow({
    runId: `run_${randomUUID()}`,
    resourceId: "",
    launchCredentialInjections: [
      { provider: "antigravity", connectedAccountId: accountId, injection: "file", copy: true },
    ],
  });

/** The repos live, and the running workspaces `running` lists: none unless given. */
const serviceLayer = (running: ReturnType<typeof runtimeInstanceRow>[] = []) => {
  const homes = makeInMemoryCredentialHomes(() => running);
  return Layer.mergeAll(
    ConnectedAccountRepoLayer.layer,
    ConnectedAccountSyncRepoLayer.layer,
    // Nothing here reaches a workspace's daemon: a call to it fails the test by name.
    Layer.succeed(SealantRuntime, fakeService<SealantRuntime["Service"]>({})),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          listRunningInstances: () => Effect.succeed(running),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.succeed(WorkspaceCredentialHomeRepo, homes.service),
    Layer.succeed(CredentialPlacementRepo, homes.placements),
  );
};

const account = (payload: object, expiresAt: number) =>
  Effect.gen(function* () {
    const db = yield* SealantDB;
    const owner = `user_keep_fresh_${randomUUID()}`;
    yield* db.insert(user).values({ id: owner, name: "fresh", email: `${owner}@example.test` });
    const plaintext = JSON.stringify(payload);
    return yield* (yield* ConnectedAccountRepo).createConnectedAccount({
      id: `cacc_${randomUUID()}`,
      ownerUserId: owner,
      provider: "antigravity",
      name: "default",
      kind: "antigravity-token",
      encryptedPayload: `sealed:${plaintext}`,
      encryptionKeyId: "k-test",
      payloadSha256: sha256Hex(plaintext),
      metadata: { expiresAt },
    });
  });

describe.skipIf(DATABASE_URL === undefined)("the keep-fresh sweepers (Postgres)", () => {
  const Fixture = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL ?? ""));

  layer(Fixture, { excludeTestServices: true })("on the test database", (it) => {
    it.effect(
      "leaves alone a login another refresher made fresh since the sweep listed it, never running the CLI",
      () =>
        Effect.gen(function* () {
          const now = Date.now();
          const stale = now + 5 * MINUTE;
          const listed = yield* account({ tokenJson: antigravityToken("rt-old", stale) }, stale);
          const fresh = now + HOUR;
          yield* rotate(listed, { tokenJson: antigravityToken("rt-new", fresh) }, fresh);

          // Run against the listed row, the CLI would spend rt-old; it is never started.
          const outcome = yield* refreshAntigravitySessionAccount({
            account: listed,
            credentialCipher: fakeCipher,
            targetOptions: {},
            now,
            runRefresh: () => Promise.reject(new Error("a fresh login is never refreshed")),
          });

          expect(outcome).toBe("fresh");
          const after = yield* stored(listed.id);
          expect(after?.refreshClaimedUntil).toBeNull();
          expect(after?.encryptedPayload).toBe(
            `sealed:${JSON.stringify({ tokenJson: antigravityToken("rt-new", fresh) })}`,
          );
        }).pipe(Effect.provide(serviceLayer())),
    );

    it.effect("refreshes a login rotated since the listing from its new refresh token", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const listed = yield* account(
          { tokenJson: antigravityToken("rt-spent", now + 5 * MINUTE) },
          now + 5 * MINUTE,
        );
        // Rotated, and due again: a reconnect stored a login close to its expiry.
        yield* rotate(
          listed,
          { tokenJson: antigravityToken("rt-current", now + 4 * MINUTE) },
          now + 4 * MINUTE,
        );

        const handed: string[] = [];
        const outcome = yield* refreshAntigravitySessionAccount({
          account: listed,
          credentialCipher: fakeCipher,
          targetOptions: {},
          now,
          runRefresh: async (home) => {
            const path = join(home, ANTIGRAVITY_TOKEN_REL_PATH);
            const given: { readonly token: { readonly refresh_token: string } } = JSON.parse(
              readFileSync(path, "utf8"),
            );
            handed.push(given.token.refresh_token);
            return { exitCode: 1, refusedForGood: false };
          },
        });

        expect(handed).toEqual(["rt-current"]);
        expect(outcome).toBe("failed");
        expect((yield* stored(listed.id))?.refreshClaimedUntil).toBeNull();
      }).pipe(Effect.provide(serviceLayer())),
    );

    it.effect("gives the claim back when the CLI's home cannot be set up", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const listed = yield* account(
          { tokenJson: antigravityToken("rt-1", now + 5 * MINUTE) },
          now + 5 * MINUTE,
        );
        const tmp = process.env["TMPDIR"];
        process.env["TMPDIR"] = join("/nonexistent", randomUUID());
        const ran: string[] = [];
        const outcome = yield* refreshAntigravitySessionAccount({
          account: listed,
          credentialCipher: fakeCipher,
          targetOptions: {},
          now,
          runRefresh: async (home) => {
            ran.push(home);
            return { exitCode: 0, refusedForGood: false };
          },
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              if (tmp === undefined) delete process.env["TMPDIR"];
              else process.env["TMPDIR"] = tmp;
            }),
          ),
        );

        expect(outcome).toBe("failed");
        expect(ran).toEqual([]);
        // Released at once, not held for the claim's five minutes: the next sweep can try again.
        expect((yield* stored(listed.id))?.refreshClaimedUntil).toBeNull();
      }).pipe(Effect.provide(serviceLayer())),
    );

    it.effect("leaves the claim a later refresher took once its own lapsed", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const listed = yield* account(
          { tokenJson: antigravityToken("rt-1", now + 5 * MINUTE) },
          now + 5 * MINUTE,
        );
        const successorUntil = new Date(now + 20 * MINUTE);
        // `runRefresh` is a Promise callback: it runs on this test's services.
        const runOnTest = Effect.runPromiseWith(yield* Effect.context<SealantDB>());
        const outcome = yield* refreshAntigravitySessionAccount({
          account: listed,
          credentialCipher: fakeCipher,
          targetOptions: {},
          now,
          // This pass stalls past its claim, and another worker's sweep claims the login meanwhile.
          runRefresh: () =>
            runOnTest(
              Effect.gen(function* () {
                const successor = yield* Effect.flatMap(ConnectedAccountSyncRepo, (repo) =>
                  repo.claimRefresh({
                    id: listed.id,
                    until: successorUntil,
                    now: new Date(now + 10 * MINUTE),
                  }),
                ).pipe(Effect.provide(serviceLayer()));
                expect(successor).toBeDefined();
                return { exitCode: 1, refusedForGood: false };
              }),
            ),
        });

        expect(outcome).toBe("failed");
        // Released, the second refresher would run beside a third that found the login unclaimed.
        expect((yield* stored(listed.id))?.refreshClaimedUntil).toEqual(successorUntil);
      }).pipe(Effect.provide(serviceLayer())),
    );

    it.effect("never refreshes a login nobody is using, however close to its expiry", () =>
      Effect.gen(function* () {
        const now = Date.now();
        const listed = yield* account(
          { tokenJson: antigravityToken("rt-idle", now + 2 * MINUTE) },
          now + 2 * MINUTE,
        );
        const agy = fakeAgy(antigravityToken("rt-never", now + HOUR));

        const { refreshed, handed } = yield* refreshAntigravitySessionCredentials({
          credentialCipher: fakeCipher,
          antigravityCliPath: agy.cli,
        }).pipe(
          Effect.map((count) => ({ refreshed: count, handed: agy.handed() })),
          Effect.ensuring(Effect.sync(agy.remove)),
        );

        expect(refreshed).toBe(0);
        expect(handed).toBeUndefined();
        const after = yield* stored(listed.id);
        expect(after?.encryptedPayload).toBe(listed.encryptedPayload);
        expect(after?.refreshClaimedUntil).toBeNull();
        expect(after?.metadata).not.toHaveProperty("lastRefreshOutcome");
      }).pipe(Effect.provide(serviceLayer())),
    );

    describe("a login a running workspace holds", () => {
      const accountId = `cacc_${randomUUID()}`;

      it.effect("is refreshed near its expiry from the stored token exactly as stored", () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          const now = Date.now();
          const owner = `user_keep_fresh_${randomUUID()}`;
          yield* db
            .insert(user)
            .values({ id: owner, name: "in use", email: `${owner}@example.test` });
          const tokenJson = antigravityToken("rt-held", now + 2 * MINUTE);
          const plaintext = JSON.stringify({ tokenJson });
          yield* (yield* ConnectedAccountRepo).createConnectedAccount({
            id: accountId,
            ownerUserId: owner,
            provider: "antigravity",
            name: "default",
            kind: "antigravity-token",
            encryptedPayload: `sealed:${plaintext}`,
            encryptionKeyId: "k-test",
            payloadSha256: sha256Hex(plaintext),
            metadata: { expiresAt: now + 2 * MINUTE },
          });
          const refreshedToken = antigravityToken("rt-new", now + HOUR);
          const agy = fakeAgy(refreshedToken);

          const { refreshed, handed } = yield* refreshAntigravitySessionCredentials({
            credentialCipher: fakeCipher,
            antigravityCliPath: agy.cli,
          }).pipe(
            Effect.map((count) => ({ refreshed: count, handed: agy.handed() })),
            Effect.ensuring(Effect.sync(agy.remove)),
          );

          expect(refreshed).toBe(1);
          // agy refreshes inside its own window: the expiry it is handed is the stored one.
          expect(handed).toBe(tokenJson);
          expect((yield* stored(accountId))?.encryptedPayload).toBe(
            `sealed:${JSON.stringify({ tokenJson: refreshedToken })}`,
          );
        }).pipe(Effect.provide(serviceLayer([runningWith(accountId)]))),
      );
    });

    describe("a refreshed copy a running workspace missed", () => {
      const accountId = `cacc_${randomUUID()}`;
      const running = [
        runtimeInstanceRow({
          runId: `run_${randomUUID()}`,
          endpoint: "unix:///run/sealant/keep-fresh.sock",
          launchCredentialInjections: [
            {
              provider: "antigravity",
              connectedAccountId: accountId,
              injection: "file",
              copy: true,
            },
          ],
        }),
      ];
      const recording = (fails: boolean) => {
        const written: string[] = [];
        const channel: ControlChannel = {
          health: () => Effect.void,
          writeCredentialFiles: (_target, files) => {
            if (fails)
              return Effect.fail(runtimeAdapterError(new Error("the workspace did not answer")));
            return Effect.sync(() => {
              for (const file of files) {
                written.push(Buffer.from(file.contentBase64, "base64").toString("utf8"));
              }
            });
          },
        };
        return { written, channel };
      };
      const pushIncomplete = (id: string) =>
        Effect.map(stored(id), (row) => row?.metadata["lastPushIncomplete"]);

      it.effect("is pushed again by the next sweep while the login is still fresh", () =>
        Effect.gen(function* () {
          const db = yield* SealantDB;
          // Moves the test clock on while the push waits between its tries.
          yield* Effect.forkChild(Effect.forever(TestClock.adjust("500 millis")));
          const now = Date.now();
          const owner = `user_keep_fresh_${randomUUID()}`;
          yield* db
            .insert(user)
            .values({ id: owner, name: "push", email: `${owner}@example.test` });
          const plaintext = JSON.stringify({
            tokenJson: antigravityToken("rt-1", now + 5 * MINUTE),
          });
          const listed = yield* (yield* ConnectedAccountRepo).createConnectedAccount({
            id: accountId,
            ownerUserId: owner,
            provider: "antigravity",
            name: "default",
            kind: "antigravity-token",
            encryptedPayload: `sealed:${plaintext}`,
            encryptionKeyId: "k-test",
            payloadSha256: sha256Hex(plaintext),
            metadata: { expiresAt: now + 5 * MINUTE },
          });
          const refreshedUntil = now + HOUR;

          // The sweep refreshes the login, but the workspace holding it does not answer.
          const down = recording(true);
          const refresh = yield* Effect.forkChild(
            refreshAntigravitySessionAccount({
              account: listed,
              credentialCipher: fakeCipher,
              targetOptions: {},
              now,
              controlChannel: down.channel,
              runRefresh: async (home) => {
                writeFileSync(
                  join(home, ANTIGRAVITY_TOKEN_REL_PATH),
                  antigravityToken("rt-2", refreshedUntil),
                );
                return { exitCode: 0, refusedForGood: false };
              },
            }),
          );
          expect(yield* Fiber.join(refresh)).toBe("refreshed");
          expect(yield* pushIncomplete(listed.id)).toBe(true);

          // The next sweep finds the login fresh, and the workspace back.
          const [freshRow] = (yield* (yield* ConnectedAccountRepo).listActiveByProviderKind({
            provider: "antigravity",
            kind: "antigravity-token",
          })).filter((row) => row.id === listed.id);
          if (freshRow === undefined) return yield* Effect.die("the account is not listed");
          const back = recording(false);
          const nextSweep = (row: ConnectedAccount) =>
            refreshAntigravitySessionAccount({
              account: row,
              credentialCipher: fakeCipher,
              targetOptions: {},
              now: now + MINUTE,
              controlChannel: back.channel,
              runRefresh: () => Promise.reject(new Error("a fresh login is never refreshed")),
            });
          expect(yield* nextSweep(freshRow)).toBe("fresh");

          // The copy written is the refreshed login's, never its refresh token.
          expect(back.written).toEqual([
            JSON.stringify({
              token: {
                access_token: "ya29.rt-2",
                expiry: new Date(refreshedUntil).toISOString(),
              },
            }),
          ]);
          expect(yield* pushIncomplete(listed.id)).toBe(false);

          // Pushed in full, the sweep after that writes nothing.
          const settled = yield* stored(listed.id);
          if (settled === undefined) return yield* Effect.die("the account is gone");
          expect(yield* nextSweep(settled)).toBe("fresh");
          expect(back.written).toHaveLength(1);
        }).pipe(Effect.provide(serviceLayer(running)), Effect.provide(TestClock.layer())),
      );
    });
  });
});
