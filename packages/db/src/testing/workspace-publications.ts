import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { Effect, type Scope } from "effect";
import { Client } from "pg";

import type { DB } from "../client/service.js";
import { runMigrations } from "../migrate.js";
import { workspaceBuildJobs } from "../schema.js";
import { resourceDomains, resourceDomainMembers } from "../schema/resource-domains.js";

/** An isolated migrated database, kept until `drop`. */
export interface WorkspaceJobTestDatabase extends AsyncDisposable {
  readonly url: string;
  /** Drops the database, ending any connection still open to it. */
  readonly drop: () => Promise<void>;
}

const withAdmin = async <A>(databaseUrl: string, run: (admin: Client) => Promise<A>) => {
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  try {
    return await run(admin);
  } finally {
    await admin.end();
  }
};

/**
 * An isolated migrated database for tests that sweep the entire durable job queue. Creating and
 * migrating one takes about a thousand round trips, so a file that needs several tests isolated
 * from other files opens one in `beforeAll` and drops it in `afterAll`, rather than paying for it
 * inside each test's timeout.
 */
export const openWorkspaceJobTestDatabase = async (
  databaseUrl: string,
): Promise<WorkspaceJobTestDatabase> => {
  const name = `boat_queue_${randomUUID().replaceAll("-", "")}`;
  await withAdmin(databaseUrl, (admin) => admin.query(`CREATE DATABASE "${name}"`));
  const drop = () =>
    withAdmin(databaseUrl, async (admin) => {
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    });
  const isolated = new URL(databaseUrl);
  isolated.pathname = `/${name}`;
  try {
    await runMigrations({
      databaseUrl: isolated.href,
      migrationsFolder: fileURLToPath(new URL("../../drizzle", import.meta.url)),
      log: () => undefined,
    });
  } catch (error) {
    await drop();
    throw error;
  }
  return { url: isolated.href, drop, [Symbol.asyncDispose]: drop };
};

/** {@link openWorkspaceJobTestDatabase} for as long as the calling scope: its URL. */
export const workspaceJobTestDatabase = (
  databaseUrl: string,
): Effect.Effect<string, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.promise(() => openWorkspaceJobTestDatabase(databaseUrl)),
    (database) => Effect.promise(() => database.drop()),
  ).pipe(Effect.map((database) => database.url));

/** {@link openWorkspaceJobTestDatabase} for the length of `run`. */
export const withWorkspaceJobTestDatabase = async <A>(
  databaseUrl: string,
  run: (url: string) => Promise<A>,
): Promise<A> => {
  await using database = await openWorkspaceJobTestDatabase(databaseUrl);
  return await run(database.url);
};

/**
 * An isolated database migrated up to, and not including, `migration`: what a deployment held
 * right before it. `run` writes rows of that earlier schema through `client`, then calls
 * `upgrade`, which applies every remaining migration and rejects with a migration's own error when
 * one refuses.
 */
export const withDatabaseBeforeMigration = async <A>(
  databaseUrl: string,
  migration: string,
  run: (context: {
    readonly url: string;
    readonly client: Client;
    readonly upgrade: () => Promise<void>;
  }) => Promise<A>,
): Promise<A> => {
  const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
  const earlier = (await readdir(migrationsFolder)).filter((name) => name < migration);
  if (earlier.length === 0 || !(await readdir(migrationsFolder)).includes(migration))
    throw new Error(`unknown migration ${migration}`);
  const name = `boat_upgrade_${randomUUID().replaceAll("-", "")}`;
  const before = await mkdtemp(join(tmpdir(), "sealant-migrations-"));
  const admin = new Client({ connectionString: databaseUrl });
  await admin.connect();
  let created = false;
  try {
    // The earlier migrations, by link: the runner reads a folder, and applies all of it.
    await Promise.all(
      earlier.map((folder) => symlink(join(migrationsFolder, folder), join(before, folder))),
    );
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    const isolated = new URL(databaseUrl);
    isolated.pathname = `/${name}`;
    await runMigrations({
      databaseUrl: isolated.href,
      migrationsFolder: before,
      log: () => undefined,
    });
    const client = new Client({ connectionString: isolated.href });
    await client.connect();
    try {
      return await run({
        url: isolated.href,
        client,
        upgrade: async () => {
          await runMigrations({
            databaseUrl: isolated.href,
            migrationsFolder,
            log: () => undefined,
          });
        },
      });
    } finally {
      await client.end();
    }
  } finally {
    try {
      if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
      await rm(before, { recursive: true, force: true });
    }
  }
};

/** Seed fake authorization facts only in a disposable test database. */
export const seedImageScope = (db: DB, domainId: string, owner: string) =>
  db.transaction(() =>
    Effect.gen(function* () {
      yield* db.insert(resourceDomains).values({ id: domainId, key: `stage2b:${domainId}` });
      yield* db
        .insert(resourceDomainMembers)
        .values({ resourceDomainId: domainId, userId: owner, state: "member", version: 1 });
    }),
  );

/** A newer application decision revokes image reuse without changing existing pins. */
export const revokeImageScope = (db: DB, domainId: string) =>
  db
    .update(resourceDomainMembers)
    .set({ state: "revoked", version: 2 })
    .where(eq(resourceDomainMembers.resourceDomainId, domainId));

/** Take the job claim at a deterministic build boundary. */
export const takeWorkspaceJobClaim = (db: DB, id: string) =>
  db
    .update(workspaceBuildJobs)
    .set({ workerId: "successor", attemptCount: 2 })
    .where(eq(workspaceBuildJobs.id, id));

/** Inject serialized rows to exercise the real repository parser. */
export const corruptWorkspacePublication = (
  db: DB,
  table: "job" | "runtime",
  id: string,
  value: unknown,
) =>
  table === "job"
    ? db.execute(
        sql`update oci_image_build_jobs set publication = ${JSON.stringify(value)}::jsonb where id = ${id}`,
      )
    : db.execute(
        sql`update workspace_runtime_instances set publication = ${JSON.stringify(value)}::jsonb where run_id = ${id}`,
      );

/** Exercise each refusal using the persisted authorization state. */
export const setImageScopeState = (
  db: DB,
  domainId: string,
  state: "active" | "fenced" | "archived",
) => db.update(resourceDomains).set({ state }).where(eq(resourceDomains.id, domainId));
