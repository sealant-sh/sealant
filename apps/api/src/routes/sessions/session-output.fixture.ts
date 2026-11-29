/**
 * What the session output routes read, faked for their tests: a session row, the daemon's output
 * journal for it (sealantd's rules: sequences from 0, the oldest rotated out, follow from a cursor,
 * `Exited` last) and the run's record of its output. The daemon fake records the input, resizes and
 * signals it is sent; the record fake counts its reads.
 */
import { createHash } from "node:crypto";

import {
  AccessTokenRepo,
  RunRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  type AccessTokenScope,
  type WorkspaceSession,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  accessTokenRow,
  runtimeInstanceRow,
  sessionRow,
  workspaceRow,
} from "@sealant/db/testing/rows";
import { TelemetryQuery } from "@sealant/telemetry";
import {
  SealantRuntime,
  SealantSessionOutputCut,
  type SealantSession,
  type SealantSessionExit,
  type SealantSessionOutput,
} from "@sealant/workspaces";
import { Effect, Layer, Option, Queue, Stream } from "effect";

export const OWNER = "usr_1";
export const SESSION_ID = "sess_1";
const DAEMON_SESSION_ID = "dsess_1";

const encoder = new TextEncoder();

export const session = (overrides: Partial<WorkspaceSession> = {}): WorkspaceSession =>
  sessionRow({
    id: SESSION_ID,
    workspaceId: "wks_1",
    runId: "run_1",
    ownerUserId: OWNER,
    status: "running",
    daemonSessionId: DAEMON_SESSION_ID,
    daemonProcessId: "proc_1",
    ...overrides,
  });

export interface FakeJournal {
  /** The sequence of `records[0]`: the records before it were rotated out. */
  readonly firstAvailable: bigint;
  readonly records: ReadonlyArray<string>;
  /** Present once the session exited: `Exited` follows the records. */
  readonly exit?: SealantSessionExit;
  /** Output that arrives live after the records, ending at its `Exited`. */
  readonly live?: Queue.Queue<SealantSessionOutput>;
}

/** What the daemon was sent. */
export interface DaemonCalls {
  readonly input: string[];
  readonly resizes: Array<readonly [number, number]>;
  readonly signals: Array<readonly [string, number]>;
}

export const daemonCalls = (): DaemonCalls => ({ input: [], resizes: [], signals: [] });

export const fakeDaemon = (journal: FakeJournal, calls: DaemonCalls): SealantSession => {
  const next = journal.firstAvailable + BigInt(journal.records.length);
  return fakeService<SealantSession>({
    sessionOutputWindow: () =>
      Effect.succeed({
        firstAvailableSequence: journal.firstAvailable,
        nextSequence: next,
        ...(journal.exit === undefined ? {} : { exit: journal.exit }),
      }),
    followSessionOutput: (sessionId, from) => {
      if (from < journal.firstAvailable) {
        return Stream.fail(new SealantSessionOutputCut({ sessionId, reason: "rotated out" }));
      }
      const replay = Stream.fromIterable(
        journal.records.flatMap((text, index): SealantSessionOutput[] => {
          const sequence = journal.firstAvailable + BigInt(index);
          return sequence < from ? [] : [{ _tag: "Output", sequence, data: encoder.encode(text) }];
        }),
      );
      const rest =
        journal.live !== undefined
          ? Stream.fromQueue(journal.live).pipe(Stream.takeUntil((item) => item._tag === "Exited"))
          : journal.exit !== undefined
            ? Stream.succeed<SealantSessionOutput>({ _tag: "Exited", ...journal.exit })
            : Stream.never;
      return Stream.concat(replay, rest);
    },
    writeSessionInput: (_sessionId, data) =>
      Effect.sync(() => {
        calls.input.push(new TextDecoder().decode(data));
      }),
    resizePty: (_sessionId, cols, rows) =>
      Effect.sync(() => {
        calls.resizes.push([cols, rows]);
      }),
    signalProcess: (processId, signal) =>
      Effect.sync(() => {
        calls.signals.push([processId, signal]);
      }),
  });
};

/** The session's recorded output: non-empty chunks with their telemetry sequences, in order. */
export interface FakeRecord {
  readonly chunks: ReadonlyArray<{ readonly sequence: bigint; readonly text: string }>;
  readonly missingEvents?: boolean;
  /** Fails every read, as an unreachable database would. */
  readonly unreadable?: boolean;
}

/** How many times the record was read. */
export interface RecordReads {
  count: number;
}

const recordQuery = (record: () => FakeRecord, reads: RecordReads) => {
  const read = <A>(answer: (current: FakeRecord) => A) =>
    Effect.suspend(() => {
      reads.count += 1;
      const current = record();
      return current.unreadable === true
        ? Effect.die(new Error("database gone"))
        : Effect.succeed(answer(current));
    });
  return fakeService<TelemetryQuery["Service"]>({
    sessionOutput: (_runId, _sessionId, options) =>
      read((current) =>
        current.chunks
          .filter((chunk) => chunk.sequence >= (options.fromSequence ?? 0n))
          .slice(0, options.limit ?? 500)
          .map((chunk) => ({
            sequence: chunk.sequence,
            stream: 5,
            streamOffset: 0n,
            bytes: encoder.encode(chunk.text),
            missing: false,
          })),
      ),
    sessionOutputOrdinal: (_runId, _sessionId, sequence) =>
      read((current) => BigInt(current.chunks.filter((chunk) => chunk.sequence < sequence).length)),
    sessionOutputSequenceAt: (_runId, _sessionId, ordinal) =>
      read((current) => Option.fromUndefinedOr(current.chunks[Number(ordinal)]?.sequence)),
    hasMissingEvents: () => read((current) => current.missingEvents === true),
  });
};

/** A user access token holding `scopes`, presented as this secret. */
export const tokenSecret = (scopes: readonly AccessTokenScope[]) => `slt_${scopes.join("_")}`;

/** The user access tokens the fake knows, by the scopes each holds. */
const TOKEN_SCOPES: ReadonlyArray<readonly AccessTokenScope[]> = [
  ["session:read"],
  ["session:read", "session:input"],
];

const hashOf = (secret: string) => createHash("sha256").update(secret).digest("hex");

export interface Served {
  readonly session: WorkspaceSession;
  /** The daemon's journal; none when the workspace has no ready runtime. */
  readonly journal?: FakeJournal;
  readonly calls?: DaemonCalls;
  /** A getter, so a test can make the record grow, as ingestion would. */
  readonly record?: () => FakeRecord;
  readonly reads?: RecordReads;
}

/** The services the session output routes read, answering as `served` says. */
export const sessionOutputServices = (served: Served) =>
  Layer.mergeAll(
    Layer.succeed(
      WorkspaceSessionRepo,
      fakeService({ getSessionById: () => Effect.succeed(served.session) }),
    ),
    Layer.succeed(
      WorkspaceRepo,
      fakeService({
        getWorkspaceById: (id: string) =>
          Effect.succeed(
            workspaceRow({
              id,
              ownerUserId: OWNER,
              latestRunId: served.journal === undefined ? null : "att_1",
            }),
          ),
      }),
    ),
    Layer.succeed(
      WorkspaceRuntimeInstanceRepo,
      fakeService({
        getRuntimeInstanceByRunId: (runId: string) =>
          Effect.succeed(runtimeInstanceRow({ runId, status: "ready", adapter: "docker" })),
      }),
    ),
    Layer.succeed(RunRepo, fakeService({})),
    Layer.succeed(
      SealantRuntime,
      fakeService({
        connect: () =>
          served.journal === undefined
            ? Effect.die(new Error("no daemon in this test"))
            : Effect.succeed(fakeDaemon(served.journal, served.calls ?? daemonCalls())),
      }),
    ),
    Layer.succeed(
      TelemetryQuery,
      recordQuery(served.record ?? (() => ({ chunks: [] })), served.reads ?? { count: 0 }),
    ),
    Layer.succeed(
      AccessTokenRepo,
      fakeService({
        getTokenByHash: (hash: string) => {
          const scopes = TOKEN_SCOPES.find((held) => hashOf(tokenSecret(held)) === hash);
          return Effect.succeed(
            scopes === undefined
              ? undefined
              : accessTokenRow({ ownerUserId: OWNER, scopes: [...scopes], tokenHash: hash }),
          );
        },
      }),
    ),
  );
