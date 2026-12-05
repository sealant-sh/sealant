/**
 * The migration `stored_arguments_withheld` against a real, migrated Postgres. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; it writes rows under fresh ids and removes
 * them).
 *
 * It puts the database back to how it was before the migration (the triggers dropped), stores
 * rows the way an older control plane did, with a secret in a process's arguments (the run record),
 * a run's command and a session's argv, then runs the migration file as shipped and checks that:
 *   - the secret is in no row of any table;
 *   - each rewritten row says what TypeScript would have stored (ingest == purge);
 *   - running the file again changes nothing;
 *   - a writer that still sends arguments has them withheld by the database.
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/process-args-purge.db.test.ts
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

import { describe, expect, layer } from "@effect/vitest";
import {
  runs,
  SealantDB,
  telemetryEvents,
  telemetryTimeline,
  user,
  workspaceSessions,
  workspaces,
  describeArguments,
  type NewTelemetryEvent,
  SealantDBLayer,
} from "@sealant/db";
import { eq, sql } from "drizzle-orm";
import { Effect, Layer, Redacted } from "effect";

import { deriveTimelineRow, eventRowToNormalized, withholdProcessArgs } from "./normalize.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

// @sealant/db resolves to its src/index.ts; the migrations sit beside src/.
const MIGRATION = new URL(
  "../drizzle/20261006054100_stored_arguments_withheld/migration.sql",
  pathToFileURL(createRequire(import.meta.url).resolve("@sealant/db")),
);

/** A secret file's bytes, base64, the way Mend's delivery wrote them through `sh -c`. */
const SECRET = `aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/${randomUUID()}`;
const SECRET_B64 = Buffer.from(SECRET).toString("base64");
const SCRIPT = `printf '%s' '${SECRET_B64}' | base64 -d > ~/.aws/credentials.mend-secret-part-0`;

const runMigration = (statements: readonly string[]) =>
  Effect.gen(function* () {
    const handle = yield* SealantDB;
    for (const statement of statements) {
      yield* handle.execute(sql.raw(statement));
    }
  });

/** Every table, in every schema, that has a row whose text holds `needle`. */
const tablesHolding = (needle: string) =>
  Effect.gen(function* () {
    const handle = yield* SealantDB;
    const tables = yield* handle.execute<{ schema: string; name: string }>(
      sql`
      SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
      WHERE table_type = 'BASE TABLE' AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
      "objects",
    );
    const holding: string[] = [];
    for (const table of tables) {
      const found = yield* handle.execute<{ hit: boolean }>(
        sql`SELECT EXISTS (SELECT 1 FROM ${sql.identifier(table.schema)}.${sql.identifier(table.name)} AS t WHERE t::text LIKE ${`%${needle}%`}) AS hit`,
        "objects",
      );
      if (found[0]?.hit === true) holding.push(`${table.schema}.${table.name}`);
    }
    return holding;
  });

describe.skipIf(DATABASE_URL === undefined)("the process-arguments purge (Postgres)", () => {
  const db = SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL!));
  const suffix = randomUUID();
  const userId = `user_purge_${suffix}`;
  const workspaceId = `ws_purge_${suffix}`;
  const runId = `run_purge_${suffix}`;
  const runtimeId = `rt_purge_${suffix}`;
  const sessionRunId = `run_purge_session_${suffix}`;
  const run = <A, E>(effect: Effect.Effect<A, E, SealantDB>) => effect.pipe(Effect.provide(db));

  const migrationStatements: Effect.Effect<readonly string[]> = Effect.promise(() =>
    readFile(MIGRATION, "utf8"),
  ).pipe(
    Effect.map((file) =>
      file
        .split("--> statement-breakpoint")
        .map((statement) => statement.trim())
        .filter((statement) => statement.length > 0),
    ),
  );

  const event = (sequence: bigint, payloadCase: string, payload: Record<string, unknown>) =>
    ({
      eventId: `evt_purge_${suffix}_${sequence.toString()}`,
      runId,
      runtimeId,
      schemaVersion: 1,
      sequence,
      observedAt: sequence,
      monotonicTimestamp: sequence,
      captureMethod: 1,
      confidence: 1,
      payloadCase,
      payload,
    }) satisfies NewTelemetryEvent;

  /** Stores an event and its timeline row exactly as an older control plane did: args and all. */
  const storeLegacy = (
    sequence: bigint,
    payloadCase: string,
    payload: Record<string, unknown>,
    summary: string,
  ) =>
    Effect.gen(function* () {
      const handle = yield* SealantDB;
      yield* handle.insert(telemetryEvents).values(event(sequence, payloadCase, payload));
      yield* handle.insert(telemetryTimeline).values({
        eventId: `evt_purge_${suffix}_${sequence.toString()}`,
        runId,
        sequence,
        kind: payloadCase,
        occurredAt: sequence,
        summary,
        refJson: payload,
      });
    });

  const readRun = Effect.gen(function* () {
    const handle = yield* SealantDB;
    const events = yield* handle
      .select()
      .from(telemetryEvents)
      .where(eq(telemetryEvents.runId, runId))
      .orderBy(telemetryEvents.sequence);
    const timeline = yield* handle
      .select()
      .from(telemetryTimeline)
      .where(eq(telemetryTimeline.runId, runId))
      .orderBy(telemetryTimeline.sequence);
    const commands = yield* handle
      .select({ id: runs.id, command: runs.command })
      .from(runs)
      .where(eq(runs.workspaceId, workspaceId))
      .orderBy(runs.id);
    const sessions = yield* handle
      .select({
        id: workspaceSessions.id,
        argv: workspaceSessions.argv,
        argCount: workspaceSessions.argCount,
        argLengths: workspaceSessions.argLengths,
      })
      .from(workspaceSessions)
      .where(eq(workspaceSessions.workspaceId, workspaceId))
      .orderBy(workspaceSessions.id);
    return { events, timeline, commands, sessions };
  });

  /** A session (and its run) stored the way an older control plane did: the whole argv. */
  const storeLegacySession = (id: string, argv: readonly string[]) =>
    Effect.gen(function* () {
      const handle = yield* SealantDB;
      yield* handle.insert(workspaceSessions).values({
        id: `sess_${id}_${suffix}`,
        workspaceId,
        runId: sessionRunId,
        ownerUserId: userId,
        argv,
        cols: 80,
        rows: 24,
      });
    });
  const Fixture = Layer.effectDiscard(
    Effect.acquireRelease(Effect.void, () =>
      Effect.gen(function* () {
        // Whatever happened above, the database leaves with the migration applied.
        yield* run(runMigration(yield* migrationStatements));
        yield* run(
          Effect.gen(function* () {
            const handle = yield* SealantDB;
            yield* handle.delete(workspaces).where(eq(workspaces.id, workspaceId)); // cascades runs -> telemetry_*
            yield* handle.delete(user).where(eq(user.id, userId));
          }),
        );
      }).pipe(Effect.orDie),
    ),
  );

  layer(Fixture, { excludeTestServices: true })((it) => {
    it.effect(
      "withholds the arguments already stored, the same way ingest does, and only once",
      () =>
        Effect.gen(function* () {
          const statements = yield* migrationStatements;
          const legacyStarted = {
            $typeName: "sealant.v1.ProcessStarted",
            pid: 7,
            pgid: 7,
            pidfd: true,
            executable: "sh",
            args: ["-c", SCRIPT, "ünï"],
            cwd: "/home/alice",
            startedAt: "1751846400000000",
          };
          const legacySummary = `exec sh -c ${SCRIPT} ünï`;

          yield* run(
            Effect.gen(function* () {
              const handle = yield* SealantDB;
              const now = new Date();
              yield* handle.insert(user).values({
                id: userId,
                name: "purge-it",
                email: `${userId}@example.test`,
                createdAt: now,
                updatedAt: now,
              });
              yield* handle
                .insert(workspaces)
                .values({ id: workspaceId, ownerUserId: userId, createdAt: now, updatedAt: now });
              // The database as it was before the migration: no triggers. One statement per query: the
              // driver prepares every query, and Postgres prepares a single command.
              yield* runMigration([
                `DROP TRIGGER IF EXISTS "telemetry_events_withhold_process_args" ON "telemetry_events"`,
                `DROP TRIGGER IF EXISTS "telemetry_timeline_withhold_process_args" ON "telemetry_timeline"`,
                `DROP TRIGGER IF EXISTS "runs_withhold_command_args" ON "runs"`,
                `DROP TRIGGER IF EXISTS "workspace_sessions_withhold_args" ON "workspace_sessions"`,
              ]);
              yield* handle.insert(runs).values([
                {
                  id: runId,
                  workspaceId,
                  ownerUserId: userId,
                  harnessId: "exec",
                  createdAt: now,
                  updatedAt: now,
                },
                {
                  // A session's run kept the session's whole argv as its command.
                  id: sessionRunId,
                  workspaceId,
                  ownerUserId: userId,
                  harnessId: "session",
                  mode: "interactive",
                  command: { executable: "sh", args: ["-c", SCRIPT], cwd: "/workspace/repo" },
                  createdAt: now,
                  updatedAt: now,
                },
              ]);
              yield* storeLegacySession("prompt", ["sh", "-c", SCRIPT]);
              yield* storeLegacySession("shell", ["bash"]);
              yield* storeLegacy(1n, "processStarted", legacyStarted, legacySummary);
              yield* storeLegacy(
                2n,
                "processStarted",
                { executable: "bash", args: [], cwd: "/" },
                "exec bash",
              );
              yield* storeLegacy(
                3n,
                "processStarted",
                { executable: "true", args: ["x"], cwd: "/" },
                "exec true x",
              );
              yield* storeLegacy(
                4n,
                "processExited",
                { exitCode: 0, reason: 1 },
                "exit code=0 reason=1",
              );
            }),
          );
          expect(yield* run(tablesHolding(SECRET_B64))).toEqual(
            expect.arrayContaining([
              "public.runs",
              "public.telemetry_events",
              "public.telemetry_timeline",
              "public.workspace_sessions",
            ]),
          );

          yield* run(runMigration(statements));
          const purged = yield* run(readRun);

          // No trace of the secret anywhere in the database.
          expect(yield* run(tablesHolding(SECRET_B64))).toEqual([]);
          expect(yield* run(tablesHolding("mend-secret-part-"))).toEqual([]);

          // Each rewritten row is what ingest stores today: the purge and TypeScript agree.
          const [started, bare, single, exited] = purged.events;
          expect(started?.payload).toEqual(withholdProcessArgs(legacyStarted));
          expect(started?.payload).toMatchObject({
            args: [],
            argCount: 3,
            argLengths: [2, Buffer.byteLength(SCRIPT), Buffer.byteLength("ünï")],
            executable: "sh",
            cwd: "/home/alice",
            pid: 7,
          });
          expect(bare?.payload).toEqual({ executable: "bash", args: [], cwd: "/" });
          expect(single?.payload).toMatchObject({ args: [], argCount: 1, argLengths: [1] });
          expect(exited?.payload).toEqual({ exitCode: 0, reason: 1 });
          expect(purged.timeline.map((row) => row.summary)).toEqual([
            "exec sh (3 arguments not recorded)",
            "exec bash",
            "exec true (1 argument not recorded)",
            "exit code=0 reason=1",
          ]);
          for (const [index, row] of purged.events.entries()) {
            const rebuilt = deriveTimelineRow(eventRowToNormalized(row), runId);
            expect(purged.timeline[index]?.summary).toBe(rebuilt.summary);
            expect(purged.timeline[index]?.refJson).toEqual(rebuilt.refJson);
          }

          // A session keeps its program; its run's command keeps its executable and cwd.
          const lengths = describeArguments(["-c", SCRIPT]);
          expect(purged.sessions).toEqual([
            { id: `sess_prompt_${suffix}`, argv: ["sh"], ...lengths },
            { id: `sess_shell_${suffix}`, argv: ["bash"], argCount: null, argLengths: null },
          ]);
          expect(purged.commands).toEqual([
            { id: runId, command: null },
            {
              id: sessionRunId,
              command: { executable: "sh", args: [], ...lengths, cwd: "/workspace/repo" },
            },
          ]);

          // Idempotent: the file runs again and changes nothing, and so does the purge on its own (what
          // an operator runs after restoring an old dump).
          yield* run(runMigration(statements));
          expect(yield* run(readRun)).toEqual(purged);
          const counts = yield* run(
            Effect.gen(function* () {
              const handle = yield* SealantDB;
              return yield* handle.execute<{ target: string; rows: string }>(
                sql`SELECT * FROM sealant_purge_stored_arguments()`,
                "objects",
              );
            }),
          );
          expect(
            counts
              .filter((row) => row.target !== "pgboss.job")
              .map((row) => [row.target, Number(row.rows)]),
          ).toEqual([
            ["telemetry_events", 0],
            ["telemetry_timeline", 0],
            ["runs", 0],
            ["workspace_sessions", 0],
          ]);
          yield* run(runMigration(statements));
          expect(yield* run(readRun)).toEqual(purged);
        }),
    );

    it.effect("withholds the arguments a writer still sends, on the way in", () =>
      Effect.gen(function* () {
        yield* run(
          Effect.gen(function* () {
            yield* storeLegacy(
              10n,
              "processStarted",
              { executable: "sh", args: ["-c", SCRIPT], cwd: "/" },
              `exec sh -c ${SCRIPT}`,
            );
          }),
        );
        const { events, timeline } = yield* run(readRun);
        const stored = events.find((row) => row.sequence === 10n);
        const entry = timeline.find((row) => row.sequence === 10n);

        expect(stored?.payload).toEqual({
          executable: "sh",
          args: [],
          argCount: 2,
          argLengths: [2, Buffer.byteLength(SCRIPT)],
          cwd: "/",
        });
        expect(entry?.refJson).toEqual(stored?.payload);
        expect(entry?.summary).toBe("exec sh (2 arguments not recorded)");

        // A run's command and a session's argv, written with their arguments, keep none of them.
        yield* run(
          Effect.gen(function* () {
            const handle = yield* SealantDB;
            yield* handle
              .update(runs)
              .set({ command: { executable: "env", args: [`TOKEN=${SECRET_B64}`, "tool"] } })
              .where(eq(runs.id, runId));
            yield* storeLegacySession("late", ["env", `TOKEN=${SECRET_B64}`, "tool"]);
          }),
        );
        const after = yield* run(readRun);
        expect(after.commands.find((row) => row.id === runId)?.command).toEqual({
          executable: "env",
          args: [],
          ...describeArguments([`TOKEN=${SECRET_B64}`, "tool"]),
        });
        expect(after.sessions.find((row) => row.id === `sess_late_${suffix}`)).toEqual({
          id: `sess_late_${suffix}`,
          argv: ["env"],
          ...describeArguments([`TOKEN=${SECRET_B64}`, "tool"]),
        });
        expect(yield* run(tablesHolding(SECRET_B64))).toEqual([]);
      }),
    );
  });
});
