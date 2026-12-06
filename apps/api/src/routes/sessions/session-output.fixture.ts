/**
 * What the session output routes read, faked for their tests: a session row, the daemon's output
 * journal for it (sealantd's rules: sequences from 0, the oldest rotated out, follow from a cursor,
 * `Exited` last) and the run's record of its output. The daemon fake records the input, resizes and
 * signals it is sent, and can take its input slowly; the record fake counts its reads.
 */
import { createHash } from "node:crypto";

import {
  AccessTokenRepo,
  DatabaseTransaction,
  ControlPlaneEventBus,
  ControlPlaneEventBusLayer,
  RunRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  type AccessToken,
  type AccessTokenScope,
  type WorkspaceSession,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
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
  type SealantSession,
  type SealantSessionExit,
  type SealantSessionOutput,
} from "@sealant/workspaces";
import { type Context, type Duration, Effect, Layer, Option, Queue, Stream } from "effect";

import { testApiServices } from "../../config/api-env.fixture.js";
import type { ApiConfigError, ApiEnv } from "../../config/service.js";
import type { ServiceAuth } from "../../services/service-auth/service.js";
import {
  PING_EVERY,
  SEND_HIGH_WATER_BYTES,
  SEND_STALL_LIMIT,
  WebSocketLiveness,
  type WebSocketLivenessSettings,
} from "../web-sockets.js";
import { AccessTokenRecheckEvery } from "./access-token-standing.js";

export const OWNER = "usr_1";
export const SESSION_ID = "sess_1";
export const DAEMON_SESSION_ID = "dsess_1";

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
  /** Each signal, with the registry it went to and the id there: sealantd's wire value. */
  readonly signals: Array<readonly ["session" | "process", string, number]>;
}

export const daemonCalls = (): DaemonCalls => ({ input: [], resizes: [], signals: [] });

/**
 * A daemon whose input writes each take `latency`, as they do for a session that reads its stdin
 * slowly, counting how many were in flight at once.
 */
export interface SlowInput {
  readonly latency: Duration.Input;
  inFlight: number;
  most: number;
}

export const slowInput = (latency: Duration.Input): SlowInput => ({
  latency,
  inFlight: 0,
  most: 0,
});

export const fakeDaemon = (
  journal: FakeJournal,
  calls: DaemonCalls,
  slow?: SlowInput,
): SealantSession => {
  const next = journal.firstAvailable + BigInt(journal.records.length);
  return fakeService<SealantSession>({
    sessionOutputWindow: () =>
      Effect.succeed({
        firstAvailableSequence: journal.firstAvailable,
        nextSequence: next,
        ...(journal.exit === undefined ? {} : { exit: journal.exit }),
      }),
    followSessionOutput: (_sessionId, from) => {
      // As sealantd's attach does, a cursor older than the journal starts at its first record,
      // and the records before it are named gone.
      const rotated: SealantSessionOutput[] =
        from < journal.firstAvailable
          ? [{ kind: "skipped", from, to: journal.firstAvailable }]
          : [];
      const replay = Stream.fromIterable(
        journal.records.flatMap((text, index): SealantSessionOutput[] => {
          const sequence = journal.firstAvailable + BigInt(index);
          return sequence < from ? [] : [{ kind: "output", sequence, data: encoder.encode(text) }];
        }),
      );
      const head = Stream.concat(Stream.fromIterable(rotated), replay);
      const rest =
        journal.live !== undefined
          ? Stream.fromQueue(journal.live).pipe(Stream.takeUntil((item) => item.kind === "exited"))
          : journal.exit !== undefined
            ? Stream.succeed<SealantSessionOutput>({ kind: "exited", ...journal.exit })
            : Stream.never;
      return Stream.concat(head, rest);
    },
    writeSessionInput: (_sessionId, data) => {
      const record = Effect.sync(() => {
        calls.input.push(new TextDecoder().decode(data));
      });
      if (slow === undefined) return record;
      return Effect.sync(() => {
        slow.inFlight += 1;
        slow.most = Math.max(slow.most, slow.inFlight);
      }).pipe(
        Effect.andThen(Effect.sleep(slow.latency)),
        Effect.andThen(record),
        Effect.ensuring(
          Effect.sync(() => {
            slow.inFlight -= 1;
          }),
        ),
      );
    },
    resizePty: (_sessionId, cols, rows) =>
      Effect.sync(() => {
        calls.resizes.push([cols, rows]);
      }),
    signalSession: (sessionId, signal) =>
      Effect.sync(() => {
        calls.signals.push(["session", sessionId, signal]);
      }),
    signalProcess: (processId, signal) =>
      Effect.sync(() => {
        calls.signals.push(["process", processId, signal]);
      }),
  });
};

/**
 * The session's recorded output: non-empty chunks with their telemetry sequences, in order, each
 * with the journal record it was recorded as (`journal`, from a daemon that names it) and whether
 * its bytes were withheld (`missing`).
 */
export interface FakeRecord {
  readonly chunks: ReadonlyArray<{
    readonly sequence: bigint;
    readonly text: string;
    readonly journal?: bigint;
    readonly missing?: boolean;
  }>;
  readonly missingEvents?: boolean;
  /** Fails every read, as an unreachable database would. */
  readonly unreadable?: boolean;
}

/** How many times the record was read. */
export interface RecordReads {
  count: number;
}

const journaled = (record: FakeRecord) =>
  record.chunks.some((chunk) => chunk.journal !== undefined);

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
            bytes: chunk.missing === true ? new Uint8Array() : encoder.encode(chunk.text),
            missing: chunk.missing === true,
            journalSequence: chunk.journal,
          })),
      ),
    // As the store: by the recorded journal sequences when there are any, else by counting.
    sessionOutputOrdinal: (_runId, _sessionId, sequence) =>
      read((current) => {
        if (!journaled(current)) {
          return BigInt(current.chunks.filter((chunk) => chunk.sequence < sequence).length);
        }
        const at = current.chunks.find((chunk) => chunk.sequence >= sequence);
        if (at?.journal !== undefined) return at.journal;
        const before = current.chunks.filter((chunk) => chunk.sequence < sequence).at(-1);
        return before?.journal === undefined ? 0n : before.journal + 1n;
      }),
    sessionOutputSequenceAt: (_runId, _sessionId, ordinal) =>
      read((current) =>
        Option.fromUndefinedOr(
          journaled(current)
            ? current.chunks.find((chunk) => (chunk.journal ?? -1n) >= ordinal)?.sequence
            : current.chunks[Number(ordinal)]?.sequence,
        ),
      ),
    sessionOutputJournaled: () => read(journaled),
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

/**
 * User access tokens by the secret each is presented as. A test changes a row in place, as a
 * revocation or another replica's write would, and the next lookup reads it.
 */
export type TokenStore = Map<string, AccessToken>;

export interface Served {
  readonly session: WorkspaceSession;
  /** The tokens the fake knows; without it, one per `TOKEN_SCOPES` entry, all `tok_1`. */
  readonly tokens?: TokenStore;
  /** The bus the routes subscribe to, built once so the test can publish on it; else a fresh one. */
  readonly bus?: Context.Context<ControlPlaneEventBus>;
  /** How often an open connection's token is read again; the default is the route's. */
  readonly recheckEvery?: Duration.Input;
  /** How the attach socket is pinged and bounded; the default is the route's. */
  readonly liveness?: Partial<WebSocketLivenessSettings>;
  /** The daemon's journal; none when the workspace has no ready runtime. */
  readonly journal?: FakeJournal;
  readonly calls?: DaemonCalls;
  readonly slowInput?: SlowInput;
  /** A getter, so a test can make the record grow, as ingestion would. */
  readonly record?: () => FakeRecord;
  readonly reads?: RecordReads;
}

/** The services the session output routes read, answering as `served` says. */
/** What the session output routes need, with the API's settings naming `serviceKey` when given. */
export const sessionOutputServices = (
  served: Served,
  serviceKey?: string,
): Layer.Layer<
  | AccessTokenRepo
  | ApiEnv
  | ControlPlaneEventBus
  | DatabaseTransaction
  | RunRepo
  | SealantRuntime
  | ServiceAuth
  | TelemetryQuery
  | WorkspaceCaptureDrainRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo
  | WorkspaceRuntimeLaunchRepo
  | WorkspaceRuntimeRemainsRepo
  | WorkspaceSessionRepo,
  ApiConfigError
> =>
  Layer.mergeAll(
    testApiServices(serviceKey === undefined ? {} : { SEALANT_SERVICE_KEYS: serviceKey }),
    // Its runtimes are never Boat VMs, so their capture ledger is never read.
    Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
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
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: (runId: string) =>
            Effect.succeed(runtimeInstanceRow({ runId, status: "ready", adapter: "docker" })),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.succeed(RunRepo, fakeService({})),
    Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
    Layer.succeed(
      SealantRuntime,
      fakeService({
        connect: () =>
          served.journal === undefined
            ? Effect.die(new Error("no daemon in this test"))
            : Effect.succeed(
                fakeDaemon(served.journal, served.calls ?? daemonCalls(), served.slowInput),
              ),
      }),
    ),
    Layer.succeed(
      TelemetryQuery,
      recordQuery(served.record ?? (() => ({ chunks: [] })), served.reads ?? { count: 0 }),
    ),
    Layer.succeed(
      AccessTokenRepo,
      served.tokens === undefined ? scopedTokens : storedTokens(served.tokens),
    ),
    served.bus === undefined
      ? ControlPlaneEventBusLayer.layerMemory
      : Layer.succeedContext(served.bus),
    served.recheckEvery === undefined
      ? Layer.empty
      : Layer.succeed(AccessTokenRecheckEvery, served.recheckEvery),
    served.liveness === undefined
      ? Layer.empty
      : Layer.succeed(WebSocketLiveness, {
          pingEvery: served.liveness.pingEvery ?? PING_EVERY,
          highWaterBytes: served.liveness.highWaterBytes ?? SEND_HIGH_WATER_BYTES,
          stallLimit: served.liveness.stallLimit ?? SEND_STALL_LIMIT,
        }),
  );

const scopedTokens = fakeService<AccessTokenRepo["Service"]>({
  getTokenByHash: (hash: string) => {
    const scopes = TOKEN_SCOPES.find((held) => hashOf(tokenSecret(held)) === hash);
    return Effect.succeed(
      scopes === undefined
        ? undefined
        : accessTokenRow({ ownerUserId: OWNER, scopes: [...scopes], tokenHash: hash }),
    );
  },
});

const storedTokens = (tokens: TokenStore) =>
  fakeService<AccessTokenRepo["Service"]>({
    getTokenByHash: (hash: string) =>
      Effect.sync(() => [...tokens.values()].find((token) => token.tokenHash === hash)),
    getTokenById: (id: string) =>
      Effect.sync(() => [...tokens.values()].find((token) => token.id === id)),
  });

/** A store of user access tokens of `OWNER`, each `[secret, id, scopes, expiresAt?]`. */
export const tokenStore = (
  entries: ReadonlyArray<
    readonly [secret: string, id: string, scopes: readonly AccessTokenScope[], expiresAt?: Date]
  >,
): TokenStore =>
  new Map(
    entries.map(([secret, id, scopes, expiresAt]) => [
      secret,
      accessTokenRow({
        id,
        ownerUserId: OWNER,
        scopes: [...scopes],
        tokenHash: hashOf(secret),
        expiresAt: expiresAt ?? null,
      }),
    ]),
  );
