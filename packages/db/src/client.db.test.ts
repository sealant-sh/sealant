/**
 * A database handle owns its connection pool: closing it ends the pool. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; nothing is written).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/client.db.test.ts
 */
import { sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { describe, expect, it } from "vitest";

import { openSealantDB } from "./client.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const decodeCount = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ count: Schema.String })));

/** The sessions this database has open under `application`, read on a connection of its own. */
const openSessions = async (application: string): Promise<number> => {
  await using admin = await openSealantDB(DATABASE_URL ?? "");
  const rows = await Effect.runPromise(
    admin.db.execute(
      sql`SELECT count(*)::text AS count FROM pg_stat_activity WHERE application_name = ${application}`,
    ),
  );
  return Number(decodeCount(rows)[0]?.count ?? "0");
};

/** The test database's URL, with its sessions named `application`. */
const urlNamed = (application: string): string => {
  const url = new URL(DATABASE_URL ?? "");
  url.searchParams.set("application_name", application);
  return url.toString();
};

describe.skipIf(DATABASE_URL === undefined)("openSealantDB (Postgres)", () => {
  it("closes its pool on close: the server's sessions end and later queries fail", async () => {
    const application = `sealant-db-handle-${String(process.pid)}-${String(Date.now())}`;
    const handle = await openSealantDB(urlNamed(application));
    await Effect.runPromise(handle.db.execute(sql`SELECT 1`));
    expect(await openSessions(application)).toBeGreaterThan(0);

    await handle.close();
    expect(await openSessions(application)).toBe(0);
    await expect(Effect.runPromise(handle.db.execute(sql`SELECT 1`))).rejects.toThrow();
    // A second close (an `await using` after an explicit close) is harmless.
    await handle.close();
  });

  it("closes its pool when an `await using` block ends", async () => {
    const application = `sealant-db-using-${String(process.pid)}-${String(Date.now())}`;
    {
      await using handle = await openSealantDB(urlNamed(application));
      await Effect.runPromise(handle.db.execute(sql`SELECT 1`));
      expect(await openSessions(application)).toBeGreaterThan(0);
    }
    expect(await openSessions(application)).toBe(0);
  });
});
