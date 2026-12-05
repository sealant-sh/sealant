/**
 * A daemon session's recorded output, as the session output stream reads it against a real,
 * migrated Postgres: only the session's non-empty stdout and pty-output chunks count, in sequence
 * order, so the `n`th is the journal's record `n` (or, recorded with journal sequences, each chunk
 * is the record it names, whatever the record lost); and a record is said to miss events only for a
 * sequence gap or events the daemon dropped, not for output the budget withheld. Gated on
 * SEALANT_TEST_DATABASE_URL (a disposable database; rows go under a fresh owner, removed at the end).
 *
 *   SEALANT_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run src/session-output.db.test.ts
 */
import { randomUUID } from "node:crypto";

import {
  runs,
  SealantDB,
  telemetryLossSpans,
  telemetryScrollback,
  user,
  workspaces,
  SealantDBLayer,
} from "@sealant/db";
import { eq } from "drizzle-orm";
import { Effect, Layer, Option } from "effect";
import { describe, expect, it } from "vitest";

import * as ArtifactStoreLayer from "./artifact-store/layer.js";
import * as TelemetryQueryLayer from "./query/layer.js";
import { TelemetryQuery } from "./query/service.js";

const DATABASE_URL = process.env.SEALANT_TEST_DATABASE_URL;

const SESSION = "dsess_1";
const STDOUT = 2;
const STDERR = 3;
const PTY_OUTPUT = 5;

const TestLayer = () => {
  const db = SealantDBLayer.layerFromUrl(DATABASE_URL ?? "");
  return Layer.mergeAll(
    TelemetryQueryLayer.layer.pipe(
      Layer.provide(Layer.mergeAll(db, ArtifactStoreLayer.layer.pipe(Layer.provide(db)))),
    ),
    db,
  );
};

const seed = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  const runId = `run_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db.insert(user).values({ id: owner, name: "output", email: `${owner}@example.test` });
  yield* db.insert(workspaces).values({ id: `ws_${id}`, ownerUserId: owner });
  yield* db
    .insert(runs)
    .values({ id: runId, workspaceId: `ws_${id}`, ownerUserId: owner, harnessId: "session" });
  const chunk = (
    sequence: bigint,
    sessionId: string,
    stream: number,
    byteCount: bigint,
    journalSequence?: bigint,
  ) =>
    db.insert(telemetryScrollback).values({
      ...(journalSequence === undefined ? {} : { journalSequence }),
      eventId: `evt_${id}_${sequence}`,
      runId,
      processId: "proc_1",
      sessionId,
      stream,
      streamOffset: sequence * 100n,
      byteCount,
      sequence,
    });
  // The session's output is sequences 1, 5 and 6; the rest is not.
  yield* chunk(1n, SESSION, PTY_OUTPUT, 3n);
  yield* chunk(2n, SESSION, PTY_OUTPUT, 0n);
  yield* chunk(3n, SESSION, STDERR, 4n);
  yield* chunk(4n, "dsess_other", PTY_OUTPUT, 5n);
  yield* chunk(5n, SESSION, PTY_OUTPUT, 2n);
  yield* chunk(6n, SESSION, STDOUT, 1n);
  return runId;
});

/**
 * A session recorded with its journal sequences, whose record lost the event carrying journal
 * record 1: records 0, 2 and 3 are telemetry sequences 10, 12 and 13.
 */
const seedJournaled = Effect.gen(function* () {
  const db = yield* SealantDB;
  const id = randomUUID();
  const owner = `user_${id}`;
  const runId = `run_${id}`;
  yield* Effect.addFinalizer(() =>
    Effect.orDie(db.delete(user).where(eq(user.id, owner))).pipe(Effect.ignore),
  );
  yield* db.insert(user).values({ id: owner, name: "output", email: `${owner}@example.test` });
  yield* db.insert(workspaces).values({ id: `ws_${id}`, ownerUserId: owner });
  yield* db
    .insert(runs)
    .values({ id: runId, workspaceId: `ws_${id}`, ownerUserId: owner, harnessId: "session" });
  for (const [sequence, journalSequence] of [
    [10n, 0n],
    [12n, 2n],
    [13n, 3n],
  ] as const) {
    yield* db.insert(telemetryScrollback).values({
      eventId: `evt_${id}_${sequence}`,
      runId,
      processId: "proc_1",
      sessionId: SESSION,
      stream: PTY_OUTPUT,
      streamOffset: sequence * 100n,
      byteCount: 1n,
      sequence,
      journalSequence,
    });
  }
  return runId;
});

describe.skipIf(DATABASE_URL === undefined)("a session's recorded output (Postgres)", () => {
  it("numbers the session's non-empty output chunks the way its journal does", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* TelemetryQuery;
        const runId = yield* seed;

        const all = yield* query.sessionOutput(runId, SESSION, {});
        expect(all.map((chunk) => chunk.sequence)).toEqual([1n, 5n, 6n]);
        expect(
          (yield* query.sessionOutput(runId, SESSION, { fromSequence: 2n, limit: 1 })).map(
            (chunk) => chunk.sequence,
          ),
        ).toEqual([5n]);
        expect(yield* query.sessionOutputOrdinal(runId, SESSION, 5n)).toBe(1n);
        expect(yield* query.sessionOutputOrdinal(runId, SESSION, 7n)).toBe(3n);
        expect(yield* query.sessionOutputSequenceAt(runId, SESSION, 2n)).toEqual(Option.some(6n));
        expect(yield* query.sessionOutputSequenceAt(runId, SESSION, 3n)).toEqual(Option.none());
      }).pipe(Effect.scoped, Effect.provide(TestLayer())),
    ));

  it("finds a journal record by the journal sequence it was recorded with, across a lost one", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const query = yield* TelemetryQuery;
        const runId = yield* seedJournaled;

        expect(yield* query.sessionOutputJournaled(runId, SESSION)).toBe(true);
        expect(
          (yield* query.sessionOutput(runId, SESSION, {})).map((chunk) => chunk.journalSequence),
        ).toEqual([0n, 2n, 3n]);
        // Record 2 is the chunk at 12, not the third chunk counted; the lost 1 reads from 2.
        expect(yield* query.sessionOutputSequenceAt(runId, SESSION, 2n)).toEqual(Option.some(12n));
        expect(yield* query.sessionOutputSequenceAt(runId, SESSION, 1n)).toEqual(Option.some(12n));
        expect(yield* query.sessionOutputSequenceAt(runId, SESSION, 4n)).toEqual(Option.none());
        expect(yield* query.sessionOutputOrdinal(runId, SESSION, 11n)).toBe(2n);
        expect(yield* query.sessionOutputOrdinal(runId, SESSION, 14n)).toBe(4n);
      }).pipe(Effect.scoped, Effect.provide(TestLayer())),
    ));

  it("says events are missing for a gap or a drop, not for withheld output", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* SealantDB;
        const query = yield* TelemetryQuery;
        const runId = yield* seed;
        const lossSpan = (id: string, fields: Partial<typeof telemetryLossSpans.$inferInsert>) =>
          db.insert(telemetryLossSpans).values({
            id: `${runId}_${id}`,
            runId,
            runtimeId: "rt_1",
            kind: "dropped_event",
            detectedVia: "marker",
            ...fields,
          });

        expect(yield* query.hasMissingEvents(runId)).toBe(false);
        // The output budget withheld content: every chunk keeps its row.
        yield* lossSpan("budget", { reason: "run output budget reached", fromSequence: 6n });
        yield* lossSpan("early_close", { kind: "early_close" });
        expect(yield* query.hasMissingEvents(runId)).toBe(false);

        yield* lossSpan("drop", { droppedCount: 3n });
        expect(yield* query.hasMissingEvents(runId)).toBe(true);
      }).pipe(Effect.scoped, Effect.provide(TestLayer())),
    ));
});
