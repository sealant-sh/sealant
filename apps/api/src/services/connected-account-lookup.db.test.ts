import { randomUUID } from "node:crypto";
import { cpSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  type ConnectedAccountProvider,
  ConnectedAccountRepo,
  type DB,
  SealantDB,
  user,
  ConnectedAccountRepoLayer,
  ConnectedAccountSyncRepoLayer,
  ConnectedAccountBindingRepoLayer,
  ConnectedAccountSyncRepo,
  ConnectedAccountBindingRepo,
} from "@sealant/db";
import { runMigrations } from "@sealant/db/migrate";
import { makeSealantDBs } from "@sealant/db/testing/handles";
import { Effect, Layer } from "effect";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { resolveSelectedConnectedAccount } from "../routes/workspaces/connected-account-selection.js";
import { lookupConnectedAccount } from "./connected-account-lookup.js";

/** Every database handle this file opens, closed once its tests are done. */
const databases = makeSealantDBs();
afterAll(() => databases.close());

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;
const POINTER_MIGRATION = "20261024184909_connected_account_defaults";

const migrationsFolder = join(
  dirname(createRequire(import.meta.url).resolve("@sealant/db/migrate")),
  "..",
  "drizzle",
);

const silent = () => {};

const migrationsWhere = (keep: (name: string) => boolean) => {
  const folder = mkdtempSync(join(tmpdir(), "sealant-migrations-"));
  for (const entry of readdirSync(migrationsFolder).filter(keep)) {
    cpSync(join(migrationsFolder, entry), join(folder, entry), { recursive: true });
  }
  return folder;
};

const insertAccount = (
  id: string,
  owner: string,
  provider: ConnectedAccountProvider,
  name: string,
  status: "active" | "invalid" | "archived",
  kind = "oauth-token",
) =>
  `insert into connected_accounts (id, owner_user_id, provider, name, kind, status,
     encrypted_payload, encryption_key_id, payload_sha256, metadata, created_at, updated_at,
     archived_at)
   values ('${id}', '${owner}', '${provider}', '${name}', '${kind}', '${status}', 'sealed',
     'k-test', 'sha', '{}'::jsonb, now(), now(), ${status === "archived" ? "now()" : "null"})`;

describe.skipIf(DATABASE_URL === undefined)("the default-pointer migration (Postgres)", () => {
  const databaseName = `sealant_pointer_${randomUUID().replaceAll("-", "")}`;
  const admin = new URL(DATABASE_URL ?? "postgresql://unused");
  const fresh = new URL(admin);
  fresh.pathname = `/${databaseName}`;
  let adminDb: DB;
  let db: DB;
  let before: Map<string, string | undefined>;

  const seeded = {
    aliceClaude: "cacc_alice_claude",
    aliceClaudeWork: "cacc_alice_claude_work",
    aliceCodexInvalid: "cacc_alice_codex",
    bobClaudeWork: "cacc_bob_claude_work",
    carolArchived: "cacc_carol_archived",
    carolClaude: "cacc_carol_claude",
    daveGithub: "cacc_dave_github",
    daveCodex: "cacc_dave_codex",
  };
  const selections: ReadonlyArray<readonly [string, ConnectedAccountProvider]> = [
    ["alice", "claude"],
    ["alice", "codex"],
    ["bob", "claude"],
    ["carol", "claude"],
    ["dave", "github"],
  ];

  beforeAll(async () => {
    adminDb = await databases.open(admin.toString());
    await Effect.runPromise(adminDb.execute(`CREATE DATABASE "${databaseName}"`));

    const earlier = migrationsWhere((entry) => entry < POINTER_MIGRATION);
    await runMigrations({ databaseUrl: fresh.toString(), migrationsFolder: earlier, log: silent });
    rmSync(earlier, { recursive: true, force: true });

    db = await databases.open(fresh.toString());
    for (const id of ["alice", "bob", "carol", "dave"]) {
      await Effect.runPromise(
        db.insert(user).values({ id, name: id, email: `${id}@example.test` }),
      );
    }
    for (const statement of [
      insertAccount(seeded.aliceClaude, "alice", "claude", "default", "active"),
      insertAccount(seeded.aliceClaudeWork, "alice", "claude", "work", "active"),
      insertAccount(seeded.aliceCodexInvalid, "alice", "codex", "default", "invalid"),
      insertAccount(seeded.bobClaudeWork, "bob", "claude", "work", "active"),
      insertAccount(seeded.carolArchived, "carol", "claude", "default", "archived"),
      insertAccount(seeded.carolClaude, "carol", "claude", "default", "active"),
      insertAccount(seeded.daveGithub, "dave", "github", "default", "active"),
      insertAccount(seeded.daveCodex, "dave", "codex", "default", "archived", "auth-json"),
    ]) {
      await Effect.runPromise(db.execute(statement));
    }

    before = new Map();
    for (const [owner, provider] of selections) {
      const rows = await Effect.runPromise(
        db.execute<{ readonly id: string }>(
          `select id from connected_accounts where owner_user_id = '${owner}'
             and provider = '${provider}' and name = 'default' and archived_at is null`,
          "objects",
        ),
      );
      before.set(`${owner} ${provider}`, rows[0]?.id);
    }

    const throughPointer = migrationsWhere((entry) => entry <= POINTER_MIGRATION);
    const { applied } = await runMigrations({
      databaseUrl: fresh.toString(),
      migrationsFolder: throughPointer,
      log: silent,
    });
    rmSync(throughPointer, { recursive: true, force: true });
    expect(applied).toEqual([POINTER_MIGRATION]);
    // The rest, so the repository reads the schema it is written for.
    await runMigrations({ databaseUrl: fresh.toString(), migrationsFolder, log: silent });
  }, 120_000);

  afterAll(async () => {
    if (adminDb !== undefined) {
      await Effect.runPromise(
        adminDb.execute(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`),
      );
    }
  });

  const run = <A, E>(
    effect: Effect.Effect<
      A,
      E,
      ConnectedAccountRepo | ConnectedAccountSyncRepo | ConnectedAccountBindingRepo
    >,
  ) =>
    Effect.runPromise(
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            ConnectedAccountRepoLayer.layer,
            ConnectedAccountSyncRepoLayer.layer,
            ConnectedAccountBindingRepoLayer.layer,
          ).pipe(Layer.provide(Layer.succeed(SealantDB, db))),
        ),
      ),
    );

  it("answers `default` with the account the name lookup answered before", async () => {
    expect(Object.fromEntries(before)).toEqual({
      "alice claude": seeded.aliceClaude,
      "alice codex": seeded.aliceCodexInvalid,
      "bob claude": undefined,
      "carol claude": seeded.carolClaude,
      "dave github": seeded.daveGithub,
    });
    for (const [owner, provider] of selections) {
      const lookup = await run(
        lookupConnectedAccount({ ownerUserId: owner, provider, selection: "default" }),
      );
      const id = lookup.kind === "missing" ? undefined : lookup.account.id;
      expect(id, `${owner} ${provider}`).toBe(before.get(`${owner} ${provider}`));
    }
  });

  it("keeps an invalid default invalid, and a person without one without one", async () => {
    const invalid = await run(
      Effect.flip(
        resolveSelectedConnectedAccount({
          ownerUserId: "alice",
          provider: "codex",
          selection: "default",
        }),
      ),
    );
    expect(invalid).toMatchObject({ code: "connected-account-invalid", provider: "codex" });
    const missing = await run(
      Effect.flip(
        resolveSelectedConnectedAccount({
          ownerUserId: "bob",
          provider: "claude",
          selection: "default",
        }),
      ),
    );
    expect(missing).toMatchObject({ code: "connected-account-missing", provider: "claude" });
    const named = await run(
      resolveSelectedConnectedAccount({
        ownerUserId: "bob",
        provider: "claude",
        selection: "work",
      }),
    );
    expect(named.id).toBe(seeded.bobClaudeWork);
  });

  it("marks only the Codex auth.json rows stored before keys had a kind as unchecked", async () => {
    const rows = await Effect.runPromise(
      db.execute<{ readonly id: string }>(
        "select id from connected_accounts where kind_unchecked order by id",
        "objects",
      ),
    );
    expect(rows).toEqual([{ id: seeded.daveCodex }]);
  });

  it("starts every account at credential revision 1", async () => {
    const rows = await Effect.runPromise(
      db.execute<{ readonly revision: number }>(
        "select distinct credential_revision as revision from connected_accounts",
        "objects",
      ),
    );
    expect(rows).toEqual([{ revision: 1 }]);
  });

  it("at start, gives a default to the first accounts an older control plane connected, and to no one who disconnected theirs", async () => {
    for (const id of ["erin", "frank", "gina", "hal"]) {
      await Effect.runPromise(
        db.insert(user).values({ id, name: id, email: `${id}@example.test` }),
      );
    }
    for (const statement of [
      insertAccount("cacc_erin_claude", "erin", "claude", "default", "active"),
      insertAccount("cacc_frank_old", "frank", "claude", "default", "active"),
      `insert into connected_account_defaults values ('frank', 'claude', 'cacc_frank_old', now())`,
      `update connected_accounts set status = 'archived', archived_at = now() where id = 'cacc_frank_old'`,
      insertAccount("cacc_frank_claude", "frank", "claude", "default", "active"),
      insertAccount("cacc_gina_claude", "gina", "claude", "default", "active"),
      insertAccount("cacc_gina_work", "gina", "claude", "work", "active"),
      `insert into connected_account_defaults values ('gina', 'claude', 'cacc_gina_work', now())`,
      insertAccount("cacc_hal_claude", "hal", "claude", "default", "active"),
      insertAccount("cacc_hal_work", "hal", "claude", "work", "active"),
      `insert into connected_account_defaults values ('hal', 'claude', 'cacc_hal_work', now())`,
    ]) {
      await Effect.runPromise(db.execute(statement));
    }
    const backfill = Effect.flatMap(ConnectedAccountRepo, (accounts) => accounts.backfillDefaults);
    await run(
      Effect.flatMap(ConnectedAccountRepo, (accounts) =>
        accounts.archiveAndClearDefault({ id: "cacc_hal_work", ownerUserId: "hal" }),
      ),
    );

    const written = await run(backfill);
    expect(written, "erin's new default and frank's repaired one").toBe(2);

    const chosen = async (owner: string) => {
      const lookup = await run(
        lookupConnectedAccount({ ownerUserId: owner, provider: "claude", selection: "default" }),
      );
      return lookup.kind === "missing" ? undefined : lookup.account.id;
    };
    expect(await chosen("erin")).toBe("cacc_erin_claude");
    expect(await chosen("frank")).toBe("cacc_frank_claude");
    expect(await chosen("gina"), "a chosen default stays").toBe("cacc_gina_work");
    expect(await chosen("hal"), "a disconnected default stays disconnected").toBeUndefined();
    expect(await chosen("alice")).toBe(seeded.aliceClaude);

    expect(await run(backfill)).toBe(0);
  });
});
