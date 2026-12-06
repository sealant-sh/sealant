/**
 * A session's output as the attach socket and the output stream serve it, in either of its two
 * numberings.
 *
 * - **Journal sequences** (`journalOutput`): sealantd's session output journal numbers each record
 *   from 0 for the session's life and keeps the newest 32 MiB. This is the attach socket's `from`
 *   and the output stream's `fromSequence`. Output is read from the daemon itself: replay of what
 *   the journal holds, then live, with no store in between. A cursor older than the journal is
 *   read from the run's record first, where the session's `n`th recorded output chunk is journal
 *   record `n`, then handed to the journal at its first record.
 * - **Telemetry sequences** (`recordedOutput`): the run's record numbers every event the daemon
 *   sent for the run, the session's output among them. This is the output stream's `from`, its
 *   ids before `fromSequence` existed, and what `outputHighWater` and the output range endpoint
 *   count in. The bytes come from the record; the journal only says when there is more to read and
 *   when the session ended, so an idle session costs no reads.
 *
 * Either stream ends with one `End` once the session has exited or failed, and fails with
 * {@link SessionOutputCut} when it stops short of that, so a caller can tell the two apart.
 */
import type { SessionEnded } from "@sealant/api-contracts";
import type {
  DatabaseTransaction,
  RunRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSession,
  WorkspaceSessionRepo,
} from "@sealant/db";
import { TelemetryQuery } from "@sealant/telemetry";
import {
  SealantControlError,
  SealantRuntime,
  type SealantSession,
  type SealantSessionExit,
} from "@sealant/workspaces";
import { Cause, Clock, Effect, Option, Schema, Stream, SubscriptionRef } from "effect";

import type { ApiEnv } from "../../config/service.js";
import { reconcileSession, resolveDaemonTarget } from "./sessions.module.js";

/**
 * One element of a session's output: where the journal stood as the read began (journal numbering
 * only, first, and only when the daemon's journal is read), a chunk with its sequence, the
 * sequences from `from` up to before `to` that are gone (journal numbering only), or the session's
 * end.
 */
export type SessionOutputItem =
  | { readonly kind: "ready"; readonly nextSequence: bigint }
  | { readonly kind: "output"; readonly sequence: bigint; readonly data: Uint8Array }
  | { readonly kind: "skipped"; readonly from: bigint; readonly to: bigint }
  | { readonly kind: "end"; readonly ended: SessionEnded };

/**
 * The output stopped before the session ended: the daemon or the store could not be read, or the
 * session has not settled and nothing can read its output now. Nothing sent was wrong; reading
 * again from the next sequence resumes it.
 */
export class SessionOutputCut extends Schema.TaggedError<SessionOutputCut>()("SessionOutputCut", {
  reason: Schema.String,
}) {}

/**
 * What reading a session's output needs: its record, and the rows that say whether it settled
 * (a Boat runtime's capture ledger among them).
 */
export type SessionOutputServices =
  | ApiEnv
  | DatabaseTransaction
  | TelemetryQuery
  | RunRepo
  | WorkspaceCaptureDrainRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceSessionRepo;

/** A session's output from some cursor. */
export type SessionOutput = Stream.Stream<
  SessionOutputItem,
  SessionOutputCut,
  SessionOutputServices
>;

/** `Stream.unwrap` for an effect whose branches answer differently-typed output streams. */
const unwrapOutput = <E, R>(effect: Effect.Effect<SessionOutput, E, R>) =>
  Stream.unwrap<SessionOutputItem, SessionOutputCut, SessionOutputServices, E, R>(effect);

// Daemon ControlErrorCode.SESSION_NOT_FOUND: the daemon no longer keeps the session.
const DAEMON_SESSION_NOT_FOUND = 8;
const PAGE_LIMIT = 500;
// While the record is behind the journal, how often it is read again, and for how long before the
// rest is taken as lost from the record (events the daemon dropped never arrive).
const RECORD_LAG_RETRY = "100 millis";
const RECORD_LAG_BUDGET_MS = 10_000;

const cutBy = (reason: string) => (cause: unknown) =>
  new SessionOutputCut({
    reason: `${reason}: ${cause instanceof Error ? cause.message : String(cause)}`,
  });

const output = (sequence: bigint, data: Uint8Array): SessionOutputItem => ({
  kind: "output",
  sequence,
  data,
});

/**
 * A recorded chunk at `sequence`: its bytes, or, when the record kept none (the run's output budget
 * withheld them), a `skipped` naming it, never an empty chunk passed off as output.
 */
const recordedItem = (
  sequence: bigint,
  chunk: { readonly bytes: Uint8Array; readonly missing: boolean },
): SessionOutputItem =>
  chunk.missing
    ? { kind: "skipped", from: sequence, to: sequence + 1n }
    : output(sequence, chunk.bytes);

const exited = (exit: SealantSessionExit): SessionOutputItem => ({
  kind: "end",
  ended: {
    status: "exited",
    ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
    ...(exit.signal === undefined ? {} : { exitSignal: exit.signal }),
  },
});

/**
 * Where nothing can follow the session's output: its `End` if the store says it settled, else a
 * cut, so the reader comes back instead of taking a running session for finished.
 */
const settledOrCut = (session: WorkspaceSession): SessionOutput =>
  unwrapOutput(
    reconcileSession(session).pipe(
      Effect.mapError(cutBy("could not read whether the session settled")),
      Effect.map((reconciled) =>
        reconciled.status === "exited" || reconciled.status === "failed"
          ? Stream.succeed<SessionOutputItem>({
              kind: "end",
              ended: {
                status: reconciled.status,
                ...(reconciled.exitCode === null ? {} : { exitCode: reconciled.exitCode }),
                ...(reconciled.exitSignal === null ? {} : { exitSignal: reconciled.exitSignal }),
              },
            })
          : Stream.fail(
              new SessionOutputCut({
                reason: "the session's daemon cannot be reached and the session has not settled",
              }),
            ),
      ),
    ),
  );

/**
 * A daemon connection to the session's workspace, for as long as the stream's scope lives; none
 * when the workspace has no ready runtime or its daemon cannot be reached. It reads the session's
 * journal and never events, so sealantd sends it none.
 */
export const connectToSessionDaemon = (session: WorkspaceSession) =>
  Effect.gen(function* () {
    const target = yield* resolveDaemonTarget(session.workspaceId).pipe(
      Effect.mapError(cutBy("could not read the session's workspace runtime")),
    );
    if (target === undefined) return Option.none<SealantSession>();
    const runtime = yield* SealantRuntime;
    return yield* runtime.connect(target, { muteEvents: true }).pipe(
      Effect.map(Option.some),
      Effect.catch((error) =>
        Effect.logWarning("could not reach the session's daemon; reading its record").pipe(
          Effect.annotateLogs({ sessionId: session.id, error: error.message }),
          Effect.as(Option.none<SealantSession>()),
        ),
      ),
    );
  });

/** The daemon's journal window for the session, or none when the daemon no longer keeps it. */
const journalWindow = (daemon: SealantSession, daemonSessionId: string) =>
  daemon.sessionOutputWindow(daemonSessionId).pipe(
    Effect.map(Option.some),
    Effect.catchIf(
      (error) => error instanceof SealantControlError && error.code === DAEMON_SESSION_NOT_FOUND,
      () => Effect.succeed(Option.none()),
    ),
    Effect.mapError(cutBy("could not read the session's output journal")),
  );

/**
 * The session's recorded output chunks numbered as journal records, from the one at `fromOrdinal`
 * and, when `untilOrdinal` is given, up to before it. Each chunk takes the journal sequence it was
 * recorded with, so a chunk the record lost leaves a gap the reader is told of, rather than the
 * chunks after it taking its number; output recorded without one is numbered by counting.
 */
const recordedJournal = (
  runId: string,
  daemonSessionId: string,
  fromOrdinal: bigint,
  untilOrdinal: bigint | undefined,
): Stream.Stream<SessionOutputItem, SessionOutputCut, TelemetryQuery> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const query = yield* TelemetryQuery;
      const start = yield* query.sessionOutputSequenceAt(runId, daemonSessionId, fromOrdinal);
      if (Option.isNone(start)) return Stream.empty;
      return Stream.paginate({ from: start.value, ordinal: fromOrdinal }, (cursor) =>
        query
          .sessionOutput(runId, daemonSessionId, { fromSequence: cursor.from, limit: PAGE_LIMIT })
          .pipe(
            Effect.map((chunks) => {
              const numbered = chunks.map((chunk, index) => ({
                chunk,
                journal: chunk.journalSequence ?? cursor.ordinal + BigInt(index),
              }));
              const firstPast =
                untilOrdinal === undefined
                  ? -1
                  : numbered.findIndex(({ journal }) => journal >= untilOrdinal);
              const wanted = firstPast === -1 ? numbered : numbered.slice(0, firstPast);
              const items = wanted.map(({ chunk, journal }) => recordedItem(journal, chunk));
              const last = wanted.at(-1);
              const done = last === undefined || wanted.length < chunks.length;
              return [
                items,
                done
                  ? Option.none()
                  : Option.some({ from: last.chunk.sequence + 1n, ordinal: last.journal + 1n }),
              ] as const;
            }),
          ),
      );
    }),
  ).pipe(Stream.mapError(cutBy("could not read the session's record")));

/**
 * The output from `from` with every jump in its sequences named: a record the reader already
 * passed is dropped, and the sequences missing before a record, or that the daemon reported gone,
 * come as one `skipped` ahead of what follows them.
 */
const namingSkips =
  (from: bigint) =>
  <E, R>(items: Stream.Stream<SessionOutputItem, E, R>): Stream.Stream<SessionOutputItem, E, R> =>
    items.pipe(
      Stream.mapAccum(
        () => from,
        (expected, item): readonly [bigint, ReadonlyArray<SessionOutputItem>] => {
          if (item.kind === "end" || item.kind === "ready") return [expected, [item]];
          if (item.kind === "skipped") {
            return item.to > expected
              ? [item.to, [{ kind: "skipped", from: expected, to: item.to }]]
              : [expected, []];
          }
          if (item.sequence < expected) return [expected, []];
          return [
            item.sequence + 1n,
            item.sequence > expected
              ? [{ kind: "skipped", from: expected, to: item.sequence }, item]
              : [item],
          ];
        },
      ),
    );

/**
 * The session's output in journal sequences from `from`, over `daemon` (none: the record alone).
 *
 * Read from the daemon's journal, it starts with `ready`: the journal's next sequence when the
 * read began, so a reader knows when the replay has caught up. Read from the record alone (no
 * daemon, or one that no longer keeps the session), there is none.
 *
 * A cursor the journal has rotated past is read from the record up to the journal's first record,
 * unless the record lost events: then its numbering no longer matches the journal's, and the
 * output resumes at the journal's first record after a `skipped` naming what is gone, sent as
 * soon as the record is read rather than with the next record. Every other jump, such as a reader
 * that fell behind the journal's rotation, is named the same way.
 */
export const journalOutput = (
  session: WorkspaceSession,
  from: bigint,
  daemon: Option.Option<SealantSession>,
): SessionOutput => journalOutputUnnamed(session, from, daemon).pipe(namingSkips(from));

const journalOutputUnnamed = (
  session: WorkspaceSession,
  from: bigint,
  daemon: Option.Option<SealantSession>,
): SessionOutput =>
  unwrapOutput(
    Effect.gen(function* () {
      const query = yield* TelemetryQuery;
      const daemonSessionId = session.daemonSessionId;
      // No daemon session yet: nothing is recorded or journaled under it.
      if (daemonSessionId === null) return settledOrCut(session);
      const recorded = Stream.concat(
        recordedJournal(session.runId, daemonSessionId, from, undefined),
        settledOrCut(session),
      );
      if (Option.isNone(daemon)) return recorded;
      const window = yield* journalWindow(daemon.value, daemonSessionId);
      if (Option.isNone(window)) return recorded;

      const first = window.value.firstAvailableSequence;
      const ready = Stream.succeed<SessionOutputItem>({
        kind: "ready",
        nextSequence: window.value.nextSequence,
      });
      // Output recorded with its journal sequences keeps them whatever the record lost; output
      // recorded without them is numbered by counting, which a lost event would throw off. What
      // the record does not hold before the journal's first record is named gone once it is read
      // (`namingSkips` drops this when the record reached it), not left until a record follows.
      const cold =
        from >= first
          ? Stream.empty
          : Stream.unwrap(
              Effect.all([
                query.sessionOutputJournaled(session.runId, daemonSessionId),
                query.hasMissingEvents(session.runId),
              ]).pipe(
                Effect.mapError(cutBy("could not read the session's record")),
                Effect.map(([journaled, missing]) =>
                  missing && !journaled
                    ? Stream.empty
                    : recordedJournal(session.runId, daemonSessionId, from, first),
                ),
              ),
            ).pipe(
              Stream.concat(
                Stream.succeed<SessionOutputItem>({ kind: "skipped", from, to: first }),
              ),
            );
      const live = daemon.value
        .followSessionOutput(daemonSessionId, from >= first ? from : first)
        .pipe(
          Stream.map((record): SessionOutputItem => {
            if (record.kind === "output") return output(record.sequence, record.data);
            if (record.kind === "skipped") return record;
            return exited(record);
          }),
          Stream.mapError(cutBy("the session's output journal stopped")),
        );
      return ready.pipe(Stream.concat(cold), Stream.concat(live));
    }),
  );

/** Where the journal stands while the record is read: how far it reaches, and how it ended. */
interface JournalProgress {
  readonly next: bigint;
  readonly ended: Option.Option<
    | { readonly kind: "exited"; readonly exit: SealantSessionExit }
    | { readonly kind: "cut"; readonly reason: string }
  >;
}

interface RecordCursor {
  /** The telemetry sequence the next read starts at. */
  readonly from: bigint;
  /** How many of the session's output chunks precede `from`: the journal record `from` reads. */
  readonly ordinal: bigint;
  /** Since when the record has been behind the journal, in epoch milliseconds. */
  readonly behindSince: Option.Option<number>;
}

/**
 * The session's output in telemetry sequences from `from`, read from the run's record. With the
 * daemon there, its journal is followed for when to read: the record is read when the journal
 * has records the record does not show yet, read again while it catches up, and the stream ends
 * once the session exited and the record holds every record before that. Without it, the record
 * is read once to its end.
 */
export const recordedOutput = (
  session: WorkspaceSession,
  from: bigint,
  daemon: Option.Option<SealantSession>,
): SessionOutput =>
  unwrapOutput(
    Effect.gen(function* () {
      const query = yield* TelemetryQuery;
      const daemonSessionId = session.daemonSessionId;
      const read = (cursor: bigint) =>
        (daemonSessionId === null
          ? Effect.succeed([])
          : query.sessionOutput(session.runId, daemonSessionId, {
              fromSequence: cursor,
              limit: PAGE_LIMIT,
            })
        ).pipe(Effect.mapError(cutBy("could not read the session's record")));
      const toItems = (
        chunks: ReadonlyArray<{
          readonly sequence: bigint;
          readonly bytes: Uint8Array;
          readonly missing: boolean;
        }>,
      ) => chunks.map((chunk) => recordedItem(chunk.sequence, chunk));

      const replay = Stream.concat(
        Stream.paginate(from, (cursor) =>
          read(cursor).pipe(
            Effect.map((chunks) => {
              const last = chunks.at(-1);
              return [
                toItems(chunks),
                last === undefined ? Option.none() : Option.some(last.sequence + 1n),
              ] as const;
            }),
          ),
        ),
        settledOrCut(session),
      );
      if (daemonSessionId === null || Option.isNone(daemon)) return replay;
      const window = yield* journalWindow(daemon.value, daemonSessionId);
      if (Option.isNone(window)) return replay;

      const progress = yield* SubscriptionRef.make<JournalProgress>({
        next: window.value.nextSequence,
        ended: Option.none(),
      });
      // The follower lives as long as the stream: `unwrap` runs this in the stream's scope.
      yield* daemon.value.followSessionOutput(daemonSessionId, window.value.nextSequence).pipe(
        Stream.runForEach((record) =>
          SubscriptionRef.update(progress, (current): JournalProgress => {
            if (record.kind === "output") return { ...current, next: record.sequence + 1n };
            // Rotated away before the follower read them, but the journal reached past them.
            if (record.kind === "skipped") return { ...current, next: record.to };
            return { ...current, ended: Option.some({ kind: "exited", exit: record }) };
          }),
        ),
        // Whatever ends the follower, a defect too, ends the stream as cut: a reader waiting on
        // `progress` is never left waiting on a follower that is gone.
        Effect.catchCause((cause) => {
          if (Cause.hasInterruptsOnly(cause)) return Effect.failCause(cause);
          const error = Cause.findErrorOption(cause);
          const cut = (reason: string) =>
            SubscriptionRef.update(progress, (current) => ({
              ...current,
              ended: Option.some({ kind: "cut" as const, reason }),
            }));
          return Option.isSome(error)
            ? cut(error.value.message)
            : Effect.logError("session output follower failed", cause).pipe(
                Effect.andThen(cut("the session's output follower failed")),
              );
        }),
        Effect.forkScoped,
      );

      const ordinal = yield* query
        .sessionOutputOrdinal(session.runId, daemonSessionId, from)
        .pipe(Effect.mapError(cutBy("could not read the session's record")));

      const step = (
        cursor: RecordCursor,
      ): Effect.Effect<
        readonly [ReadonlyArray<SessionOutputItem>, Option.Option<RecordCursor>],
        SessionOutputCut
      > =>
        Effect.gen(function* () {
          const chunks = yield* read(cursor.from);
          const last = chunks.at(-1);
          if (last !== undefined) {
            return [
              toItems(chunks),
              Option.some({
                from: last.sequence + 1n,
                // The journal record after the last one read: its own, when it was recorded.
                ordinal:
                  last.journalSequence === undefined
                    ? cursor.ordinal + BigInt(chunks.length)
                    : last.journalSequence + 1n,
                behindSince: Option.none(),
              }),
            ] as const;
          }
          const journal = yield* SubscriptionRef.get(progress);
          if (cursor.ordinal < journal.next) {
            // The journal has records the record does not show yet: it is being ingested.
            const now = yield* Clock.currentTimeMillis;
            const since = Option.getOrElse(cursor.behindSince, () => now);
            if (now - since < RECORD_LAG_BUDGET_MS) {
              yield* Effect.sleep(RECORD_LAG_RETRY);
              return [[], Option.some({ ...cursor, behindSince: Option.some(since) })] as const;
            }
            // Events the record lost never arrive: stop waiting for them.
            yield* Effect.logWarning(
              "the session's record is missing output its journal holds",
            ).pipe(
              Effect.annotateLogs({
                sessionId: session.id,
                behindBy: String(journal.next - cursor.ordinal),
              }),
            );
            return [
              [],
              Option.some({ ...cursor, ordinal: journal.next, behindSince: Option.none() }),
            ] as const;
          }
          if (Option.isSome(journal.ended)) {
            const ended = journal.ended.value;
            if (ended.kind === "cut") return yield* new SessionOutputCut({ reason: ended.reason });
            return [[exited(ended.exit)], Option.none()] as const;
          }
          // Caught up: wait for the journal to move.
          yield* SubscriptionRef.changes(progress).pipe(
            Stream.filter((next) => next.next > journal.next || Option.isSome(next.ended)),
            Stream.runHead,
          );
          return [[], Option.some(cursor)] as const;
        });

      return Stream.paginate<RecordCursor, SessionOutputItem, SessionOutputCut>(
        { from, ordinal, behindSince: Option.none() },
        step,
      );
    }),
  );
