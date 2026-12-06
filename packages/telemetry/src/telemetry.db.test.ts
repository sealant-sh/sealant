/**
 * Integration test for the vertical slice against a REAL Postgres (the dev control-plane DB).
 * Gated on SEALANT_TEST_DATABASE_URL (or DATABASE_URL) so it skips where no DB is available (mirrors runtime.test.ts skipping when
 * the sealantd binary is absent). It drives the REAL PostgresTelemetrySink + Projector + Query +
 * Ingester with a STUB SealantRuntime emitting a handcrafted EventEnvelope stream, then asserts:
 *   (a) the log is written and re-ingest is idempotent (dedup)
 *   (b) a sequence gap and an explicit drop become loss spans
 *   (c) terminal scrollback reassembles byte-exact via streamOffset
 *   (d) projection == rebuild
 *   (e) a near-2^63 bigint round-trips losslessly
 *   (f) stream-end records an early_close loss span
 *   (g) a secret in a process's arguments is in no row of any table
 */
import { create } from "@bufbuild/protobuf";
import type { MessageInitShape } from "@bufbuild/protobuf";
import { describe, expect, layer } from "@effect/vitest";
import { runs, workspaces, SealantDB, telemetryEvents, user, SealantDBLayer } from "@sealant/db";
import { EventPriority, ExitReason, StreamKind } from "@sealant/runtime-client";
import {
  CapabilitiesSchema,
  EventEnvelopeSchema,
  HealthReportSchema,
} from "@sealant/runtime-protocol";
import type { EventEnvelope } from "@sealant/runtime-protocol";
import {
  SealantRuntime,
  type SealantRuntimeService,
  type SealantSession,
} from "@sealant/workspaces";
import { count, eq, sql } from "drizzle-orm";
import { Effect, Layer, Redacted, Stream } from "effect";

import * as ArtifactStoreLayer from "./artifact-store/layer.js";
import * as ExecutionRunResolverLayer from "./attribution/layer.js";
import * as TelemetryIngesterLayer from "./ingester/layer.js";
import { TelemetryIngester } from "./ingester/service.js";
import * as TelemetryProjectorLayer from "./projector/layer.js";
import { TelemetryProjector } from "./projector/service.js";
import * as TelemetryQueryLayer from "./query/layer.js";
import { TelemetryQuery } from "./query/service.js";
import * as TelemetrySinkLayer from "./sink/layer.js";

// CI sets SEALANT_TEST_DATABASE_URL (a migrated, disposable database); DATABASE_URL is the dev one.
const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL ?? process.env.DATABASE_URL;
const RUNTIME_ID = "rt_it_telemetry";
const PROC_ID = "proc_it";
const BIG_DURATION = 9000000000000000001n;
const TARGET = { kind: "docker-exec" as const, containerId: "unused", socketPath: "unused" };

const evt = (sequence: bigint, init: MessageInitShape<typeof EventEnvelopeSchema>) =>
  create(EventEnvelopeSchema, {
    schemaVersion: 1,
    eventId: `evt_it_${sequence.toString()}`,
    runtimeId: RUNTIME_ID,
    sequence,
    observedAt: sequence * 1000n,
    monotonicTimestamp: sequence * 10n,
    captureMethod: 1,
    confidence: 1,
    ...init,
  });

// A secret-looking argument, the way Mend wrote a session token: as a shell literal in `sh -c`.
const SECRET_ARG = "mend_tok_Zq8vR3nW6yK1pL0sT9xB4cH7dF2gJ5mA";

const EVENTS: readonly EventEnvelope[] = [
  evt(1n, {
    processId: PROC_ID,
    payload: {
      case: "processStarted",
      value: {
        pid: 100,
        pgid: 100,
        executable: "/bin/sh",
        args: ["-c", `printf '%s' '${SECRET_ARG}' > ~/.mend/session-token.next && echo hi`],
        cwd: "/",
        startedAt: 1n,
      },
    },
  }),
  evt(2n, {
    processId: PROC_ID,
    payload: {
      case: "ioChunk",
      value: {
        stream: StreamKind.STDOUT,
        byteCount: 3n,
        streamOffset: 0n,
        content: new TextEncoder().encode("Hel"),
      },
    },
  }),
  evt(3n, {
    processId: PROC_ID,
    payload: {
      case: "ioChunk",
      value: {
        stream: StreamKind.STDOUT,
        byteCount: 3n,
        streamOffset: 3n,
        content: new TextEncoder().encode("lo\n"),
      },
    },
  }),
  evt(4n, {
    processId: PROC_ID,
    payload: {
      case: "processExited",
      value: { exitCode: 0, reason: ExitReason.EXITED, durationMicros: BIG_DURATION },
    },
  }),
  evt(5n, {
    payload: {
      case: "telemetryDropped",
      value: { reason: "queue_full", count: 2n, priority: EventPriority.LOW },
    },
  }),
  // gap: 6 and 7 skipped
  evt(8n, {
    payload: {
      case: "networkRequest",
      value: {
        scheme: 1,
        host: "example.com",
        port: 443,
        bytesSent: 10n,
        bytesReceived: 20n,
        durationMicros: 5n,
      },
    },
  }),
  evt(9n, {}), // no payload -> 'unknown'
];

const stubSession: SealantSession = {
  health: Effect.succeed(create(HealthReportSchema, { runtimeId: RUNTIME_ID, state: 2 })),
  // A daemon from before the spool: nothing is asked of it.
  capabilities: Effect.succeed(create(CapabilitiesSchema, { runtimeId: RUNTIME_ID, supports: [] })),
  exec: () => Effect.die("unused in test"),
  execAttached: () => Effect.die("unused in test"),
  writeStdin: () => Effect.die("unused in test"),
  bindMount: () => Effect.die("unused in test"),
  captureFlush: () => Effect.die("unused in test"),
  captureStatus: () => Effect.die("unused in test"),
  captureReplan: () => Effect.die("unused in test"),
  dotfilesApply: () => Effect.die("unused in test"),
  closeStdin: () => Effect.die("unused in test"),
  signalProcess: () => Effect.die("unused in test"),
  signalSession: () => Effect.die("unused in test"),
  openSession: () => Effect.die("unused in test"),
  closeSession: () => Effect.die("unused in test"),
  resizePty: () => Effect.die("unused in test"),
  listSessions: Effect.die("unused in test"),
  writeSessionInput: () => Effect.die("unused in test"),
  sessionOutputWindow: () => Effect.die("unused in test"),
  followSessionOutput: () => Stream.die("unused in test"),
  openForward: () => Effect.die("unused in test"),
  closeForward: () => Effect.die("unused in test"),
  shutdown: () => Effect.die("unused in test"),
  events: Stream.fromIterable(EVENTS),
  replaySpooledEvents: Effect.die("unused in test"),
  claimSpooledEvents: () => Effect.die("unused in test"),
  ackLiveEvents: () => Effect.die("unused in test"),
  ackSpooledEvents: Effect.die("unused in test"),
  eventsReadThrough: Effect.die("unused in test"),
  closed: Effect.never,
};

const stubRuntime: SealantRuntimeService = {
  connect: () => Effect.succeed(stubSession),
  openForwardConnection: () => Effect.die("unused in test"),
};

// --- Attribution scenario: a second runtime whose stream carries execution-tagged events -------

const ATTR_RUNTIME_ID = "rt_it_attr";

const attrEvt = (
  sequence: bigint,
  executionId: string | undefined,
  init: MessageInitShape<typeof EventEnvelopeSchema>,
) =>
  create(EventEnvelopeSchema, {
    schemaVersion: 1,
    eventId: `evt_attr_${sequence.toString()}`,
    runtimeId: ATTR_RUNTIME_ID,
    ...(executionId === undefined ? {} : { executionId }),
    sequence,
    observedAt: sequence * 1000n,
    monotonicTimestamp: sequence * 10n,
    captureMethod: 1,
    confidence: 1,
    ...init,
  });

const makeStubRuntime = (events: readonly EventEnvelope[], runtimeId: string) => {
  const session: SealantSession = {
    ...stubSession,
    health: Effect.succeed(create(HealthReportSchema, { runtimeId, state: 2 })),
    events: Stream.fromIterable(events),
  };
  const runtime: SealantRuntimeService = {
    connect: () => Effect.succeed(session),
    openForwardConnection: () => Effect.die("unused in test"),
  };
  return runtime;
};

const dbLayer =
  DATABASE_URL === undefined ? undefined : SealantDBLayer.layerFromUrl(Redacted.make(DATABASE_URL));

const buildTestLayer = (db: NonNullable<typeof dbLayer>, runtime: SealantRuntimeService) => {
  const runtimeLayer = Layer.succeed(SealantRuntime, runtime);
  const artifactLayer = ArtifactStoreLayer.layer.pipe(Layer.provide(db));
  const sinkLayer = TelemetrySinkLayer.layer.pipe(Layer.provide(Layer.mergeAll(db, artifactLayer)));
  const resolverLayer = ExecutionRunResolverLayer.layer.pipe(Layer.provide(db));
  return Layer.mergeAll(
    db,
    sinkLayer,
    TelemetryProjectorLayer.layer.pipe(Layer.provide(db)),
    TelemetryQueryLayer.layer.pipe(Layer.provide(Layer.mergeAll(db, artifactLayer))),
    TelemetryIngesterLayer.layerNoDeps.pipe(
      Layer.provide(Layer.mergeAll(runtimeLayer, sinkLayer, resolverLayer)),
    ),
  );
};

const runId = `run_it_${RUNTIME_ID}`;
const workspaceId = `ws_it_${RUNTIME_ID}`;
const userId = `user_it_${RUNTIME_ID}`;
// Attribution scenario rows: a launch run + an interactive "ssh" run in the SAME workspace, and a
// run in a FOREIGN workspace that must NOT be attributable from this workspace's stream.
const attrLaunchRunId = `run_it_launch_${ATTR_RUNTIME_ID}`;
const attrSshRunId = `run_it_ssh_${ATTR_RUNTIME_ID}`;
const foreignWorkspaceId = `ws_it_foreign_${ATTR_RUNTIME_ID}`;
const foreignRunId = `run_it_foreign_${ATTR_RUNTIME_ID}`;
const SSH_PROC_ID = "proc_it_ssh";

const ATTR_EVENTS: readonly EventEnvelope[] = [
  attrEvt(1n, attrSshRunId, {
    processId: SSH_PROC_ID,
    payload: {
      case: "ioChunk",
      value: {
        stream: StreamKind.STDOUT,
        byteCount: 4n,
        streamOffset: 0n,
        content: new TextEncoder().encode("ssh\n"),
      },
    },
  }),
  // Tagged with a run from ANOTHER workspace: attribution must refuse it (falls back to default).
  attrEvt(2n, foreignRunId, {
    payload: { case: "runtimeHeartbeat", value: { state: 2 } },
  }),
  // Untagged daemon event: default run, the pre-attribution behavior.
  attrEvt(3n, undefined, {
    payload: { case: "runtimeHeartbeat", value: { state: 2 } },
  }),
  // A file change sealantd tied to no execution (several ran, or none): no run claims it.
  attrEvt(4n, undefined, {
    payload: { case: "fileChange", value: { kind: 2, path: "src/shared.ts", certain: true } },
  }),
  // A file change while the ssh run's execution ran alone: the ssh run's.
  attrEvt(5n, attrSshRunId, {
    payload: { case: "fileChange", value: { kind: 2, path: "src/ssh.ts", certain: true } },
  }),
];

describe.skipIf(DATABASE_URL === undefined)(
  "@sealant/telemetry vertical slice (real Postgres)",
  () => {
    const db = dbLayer!;
    const testLayer = buildTestLayer(db, stubRuntime);

    const seed = Effect.gen(function* () {
      const handle = yield* SealantDB;
      yield* handle.delete(workspaces).where(eq(workspaces.id, workspaceId)); // cascades runs -> telemetry_*
      yield* handle.delete(workspaces).where(eq(workspaces.id, foreignWorkspaceId));
      yield* handle.delete(user).where(eq(user.id, userId));
      const now = new Date();
      yield* handle
        .insert(user)
        .values({
          id: userId,
          name: "telemetry-it",
          email: `${userId}@example.test`,
          createdAt: now,
          updatedAt: now,
        })
        .onConflictDoNothing();
      yield* handle
        .insert(workspaces)
        .values({ id: workspaceId, ownerUserId: userId, createdAt: now, updatedAt: now })
        .onConflictDoNothing();
      yield* handle
        .insert(workspaces)
        .values({ id: foreignWorkspaceId, ownerUserId: userId, createdAt: now, updatedAt: now })
        .onConflictDoNothing();
      yield* handle
        .insert(runs)
        .values([
          {
            id: runId,
            workspaceId,
            ownerUserId: userId,
            harnessId: "opencode",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: attrLaunchRunId,
            workspaceId,
            ownerUserId: userId,
            harnessId: "opencode",
            createdAt: now,
            updatedAt: now,
          },
          {
            id: attrSshRunId,
            workspaceId,
            ownerUserId: userId,
            harnessId: "ssh",
            mode: "interactive" as const,
            createdAt: now,
            updatedAt: now,
          },
          {
            id: foreignRunId,
            workspaceId: foreignWorkspaceId,
            ownerUserId: userId,
            harnessId: "opencode",
            createdAt: now,
            updatedAt: now,
          },
        ])
        .onConflictDoNothing();
    });

    const cleanup = Effect.gen(function* () {
      const handle = yield* SealantDB;
      yield* handle.delete(workspaces).where(eq(workspaces.id, workspaceId)); // cascades runs -> telemetry_*
      yield* handle.delete(workspaces).where(eq(workspaces.id, foreignWorkspaceId));
      yield* handle.delete(user).where(eq(user.id, userId));
    });
    const Fixture = Layer.effectDiscard(
      Effect.acquireRelease(
        Effect.gen(function* () {
          yield* seed.pipe(Effect.provide(db));
        }),
        () =>
          Effect.gen(function* () {
            yield* cleanup.pipe(Effect.provide(db));
          }).pipe(Effect.orDie),
      ),
    );

    layer(Fixture, { excludeTestServices: true })((it) => {
      it.effect(
        "ingests, dedups, accounts for loss, reconstructs scrollback, and rebuilds projections",
        () =>
          Effect.gen(function* () {
            const result = yield* Effect.gen(function* () {
              const ingester = yield* TelemetryIngester;
              const query = yield* TelemetryQuery;
              const projector = yield* TelemetryProjector;
              const handle = yield* SealantDB;

              const countEvents = handle
                .select({ value: count() })
                .from(telemetryEvents)
                .where(eq(telemetryEvents.runId, runId))
                .pipe(Effect.map((rows) => rows[0]?.value ?? 0));

              // First ingest.
              yield* Effect.scoped(ingester.run(runId, TARGET));
              const afterFirst = yield* countEvents;

              // (a) Re-ingest is idempotent (dedup on (runtime_id, sequence)).
              yield* Effect.scoped(ingester.run(runId, TARGET));
              const afterSecond = yield* countEvents;

              // (b) Loss accounting.
              const loss = yield* query.getLossReport(runId);

              // (c) Byte-exact scrollback.
              const chunks = yield* Stream.runCollect(
                query.reconstructScrollback(runId, PROC_ID, StreamKind.STDOUT, 1000n),
              );
              const scrollback = Buffer.concat(chunks.map((bytes) => Buffer.from(bytes))).toString(
                "utf8",
              );

              // (d) projection == rebuild.
              const timelineBefore = yield* Stream.runCollect(query.getTimeline(runId));
              yield* projector.rebuild(runId);
              const timelineAfter = yield* Stream.runCollect(query.getTimeline(runId));
              // (h) Pages: at most `limit` entries, lowest sequences first, the next page from after
              // the last one read.
              const firstPage = yield* Stream.runCollect(query.getTimeline(runId, { limit: 3 }));
              const nextPage = yield* Stream.runCollect(
                query.getTimeline(runId, {
                  fromSequence: (firstPage.at(-1)?.sequence ?? 0n) + 1n,
                  limit: 3,
                }),
              );

              // (e) bigint fidelity.
              const exitedEvent = yield* query.getEvent(runId, 4n);

              // (g) The secret argument is in no row of any table, in any schema.
              const tables = yield* handle.execute<{ schema: string; name: string }>(
                sql`
            SELECT table_schema AS schema, table_name AS name FROM information_schema.tables
            WHERE table_type = 'BASE TABLE'
              AND table_schema NOT IN ('pg_catalog', 'information_schema')`,
                "objects",
              );
              const tablesHoldingSecret: string[] = [];
              for (const table of tables) {
                const found = yield* handle.execute<{ hit: boolean }>(
                  sql`SELECT EXISTS (SELECT 1 FROM ${sql.identifier(table.schema)}.${sql.identifier(table.name)} AS t WHERE t::text LIKE ${`%${SECRET_ARG}%`}) AS hit`,
                  "objects",
                );
                if (found[0]?.hit === true) {
                  tablesHoldingSecret.push(`${table.schema}.${table.name}`);
                }
              }
              const started = yield* query.getEvent(runId, 1n);

              return {
                afterFirst,
                afterSecond,
                loss,
                scrollback,
                timelineBefore,
                timelineAfter,
                firstPage,
                nextPage,
                tablesScanned: tables.length,
                tablesHoldingSecret,
                started: started.payload,
                exitedSequence: exitedEvent.sequence,
                exitedDuration: exitedEvent.payload.durationMicros,
              };
            }).pipe(Effect.provide(testLayer));

            // (a) all 7 events persisted; re-ingest added nothing.
            expect(result.afterFirst).toBe(7);
            expect(result.afterSecond).toBe(7);

            // (b) one explicit drop (count 2), one inferred gap (6..7), and an early close.
            expect(result.loss.droppedEventCount).toBe(2n);
            expect(result.loss.sequenceGapCount).toBe(1);
            expect(result.loss.earlyClose).toBe(true); // (f)

            // (c) "Hel" + "lo\n" reassembled by streamOffset.
            expect(result.scrollback).toBe("Hello\n");

            // (d) rebuild reproduces the timeline byte-identically.
            expect(result.timelineAfter).toEqual(result.timelineBefore);
            expect(result.timelineBefore).toHaveLength(7);

            // (h) Two pages of three are the timeline's first six entries, in order.
            expect(result.firstPage).toEqual(result.timelineBefore.slice(0, 3));
            expect(result.nextPage).toEqual(result.timelineBefore.slice(3, 6));

            // (g) The process's arguments are withheld everywhere: only their count and lengths stay.
            expect(result.tablesScanned).toBeGreaterThan(10);
            expect(result.tablesHoldingSecret).toEqual([]);
            expect(result.started).toMatchObject({ executable: "/bin/sh", args: [], argCount: 2 });
            expect(result.timelineBefore[0]?.summary).toBe(
              "exec /bin/sh (2 arguments not recorded)",
            );

            // (e) near-2^63 values are stored losslessly.
            expect(result.exitedSequence).toBe(4n);
            expect(result.exitedDuration).toBe(BIG_DURATION.toString());
          }),
      );

      it.effect("attributes execution-tagged events to their run (same-workspace only)", () =>
        Effect.gen(function* () {
          const attrLayer = buildTestLayer(db, makeStubRuntime(ATTR_EVENTS, ATTR_RUNTIME_ID));

          const result = yield* Effect.gen(function* () {
            const ingester = yield* TelemetryIngester;
            const query = yield* TelemetryQuery;
            const handle = yield* SealantDB;

            // The connection's default run is the launch run; tagged events must be re-attributed.
            yield* Effect.scoped(ingester.run(attrLaunchRunId, TARGET));

            const rows = yield* handle
              .select({ eventId: telemetryEvents.eventId, runId: telemetryEvents.runId })
              .from(telemetryEvents)
              .where(eq(telemetryEvents.runtimeId, ATTR_RUNTIME_ID));

            // The scrollback projection must follow the attribution too.
            const chunks = yield* Stream.runCollect(
              query.reconstructScrollback(attrSshRunId, SSH_PROC_ID, StreamKind.STDOUT, 1000n),
            );
            const sshScrollback = Buffer.concat(chunks.map((bytes) => Buffer.from(bytes))).toString(
              "utf8",
            );

            return {
              byEvent: new Map(rows.map((row) => [row.eventId, row.runId])),
              sshScrollback,
            };
          }).pipe(Effect.provide(attrLayer));

          // Tagged with the same-workspace ssh run -> attributed to it.
          expect(result.byEvent.get("evt_attr_1")).toBe(attrSshRunId);
          // Tagged with a foreign workspace's run -> refused, falls back to the default run.
          expect(result.byEvent.get("evt_attr_2")).toBe(attrLaunchRunId);
          // Untagged -> default run.
          expect(result.byEvent.get("evt_attr_3")).toBe(attrLaunchRunId);
          // An untagged file change stays unassigned: the default run's record does not hold it.
          expect(result.byEvent.has("evt_attr_4")).toBe(false);
          expect(result.byEvent.get("evt_attr_5")).toBe(attrSshRunId);
          // The ssh run's record reads back its own bytes.
          expect(result.sshScrollback).toBe("ssh\n");
        }),
      );
    });
  },
);
