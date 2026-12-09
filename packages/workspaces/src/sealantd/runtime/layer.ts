import { spawn } from "node:child_process";
import { readFile } from "node:fs/promises";
import type { IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { Duplex } from "node:stream";

import {
  openForwardConnection,
  SealantClient,
  SealantError as SdkSealantError,
  type Channel,
} from "@sealant/runtime-client";
import {
  effectTraceContext,
  fromClient,
  SealantRuntimeClient,
  SealantDaemonError,
  SealantRuntimeEvents,
  type RuntimeClientError,
  type SealantEventsLaggedError,
} from "@sealant/runtime-client/effect";
import {
  CaptureFlushKind as WireCaptureFlushKind,
  ControlErrorCode as WireControlErrorCode,
  SessionMode as WireSessionMode,
  SessionState as WireSessionState,
  type CommandResult,
  type EventEnvelope,
} from "@sealant/runtime-protocol";
import { Context, Effect, Exit, Layer, Option, Schema, Scope, Stream } from "effect";
import { WebSocket, createWebSocketStream } from "ws";

import { countedEvents } from "../counted-events.js";
import { journalRecords } from "../journal-records.js";
import {
  captureFlushReportFromWire,
  type CaptureFlushRequest,
  captureReplanReportFromWire,
  type SealantAttachedProcess,
  SealantControlError,
  SEALANTD_OUTPUT_WINDOW_BYTES,
  type SealantDotfilesApplied,
  type SealantError,
  SealantForwardBindingUnsupported,
  type SealantForwardBound,
  type SealantOperation,
  SealantRuntime,
  type SealantRuntimeService,
  type SealantSession,
  type SealantSessionMode,
  type SealantSessionOutput,
  SealantSessionOutputCut,
  type SealantSessionOutputWindow,
  type SealantTarget,
  SealantTransport,
  type SealantTransportService,
  SealantUnexpectedError,
  TransportError,
  type WebSocketConnectMaterial,
} from "./service.js";

/** The request as the wire's `CaptureFlushArgs`: kind, and deadline and grace when given. */
const captureFlushArgs = (request: CaptureFlushRequest | undefined) => ({
  kind: request?.kind === "final" ? WireCaptureFlushKind.FINAL : WireCaptureFlushKind.SUSPEND,
  ...(request?.deadlineMs === undefined
    ? {}
    : { deadlineMs: BigInt(Math.max(0, Math.round(request.deadlineMs))) }),
  ...(request?.graceMs === undefined
    ? {}
    : { graceMs: BigInt(Math.max(0, Math.round(request.graceMs))) }),
});

/**
 * Whether a session's control connection has gone. The client fails every request still waiting on
 * a lost connection with a plain `Error`, so this is what tells that failure apart from a defect.
 */
interface ControlConnection {
  readonly lost: () => boolean;
  /** Resolves once the connection has gone, from either end. */
  readonly closed: Promise<void>;
}

const watchConnection = (duplex: Duplex): ControlConnection => {
  let lost = false;
  const { promise: closed, resolve } = Promise.withResolvers<void>();
  const onLost = () => {
    lost = true;
    resolve();
  };
  duplex.once("close", onLost);
  duplex.once("end", onLost);
  duplex.once("error", onLost);
  if (duplex.destroyed) onLost();
  return { lost: () => lost || duplex.destroyed, closed };
};

/**
 * The runtime client's typed failure as sealant's: sealantd's own answer stays a control error, and
 * anything else is a lost transport when the connection has gone, otherwise unexpected.
 */
const fromClientError =
  (connection: ControlConnection, operation: SealantOperation) =>
  (
    error: RuntimeClientError | SealantEventsLaggedError,
  ): TransportError | SealantControlError | SealantUnexpectedError => {
    if (error instanceof SealantDaemonError) {
      return new SealantControlError({
        operation,
        code: error.code,
        message: error.message,
        ...(error.detailJson === undefined || error.detailJson === ""
          ? {}
          : { detailJson: error.detailJson }),
      });
    }
    if (connection.lost()) {
      return new TransportError({
        operation,
        message: "The control connection closed before the daemon answered.",
        cause: error.cause,
      });
    }
    return new SealantUnexpectedError({
      operation,
      message: error.message,
      cause: error.cause,
    });
  };

/**
 * Maps a rejection from the runtime client's channels, or from a forward-only connection, onto the
 * typed `SealantError` channel: sealantd's own refusal stays a control error.
 */
const channelError =
  (connection: ControlConnection, operation: SealantOperation) =>
  (cause: unknown): SealantError =>
    cause instanceof SdkSealantError
      ? new SealantControlError({
          operation,
          code: cause.code,
          message: cause.message,
          ...(cause.detailJson === undefined || cause.detailJson === ""
            ? {}
            : { detailJson: cause.detailJson }),
        })
      : connection.lost()
        ? new TransportError({
            operation,
            message: "The control connection closed before the daemon answered.",
            cause,
          })
        : new SealantUnexpectedError({
            operation,
            message: cause instanceof Error ? cause.message : `${operation} failed.`,
            cause,
          });

/** `openSession` -> `open_session`: span names are lower-case (the telemetry contract). */
const snakeCaseOperation = (operation: string): string =>
  operation.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/**
 * One request to sealantd through the runtime client's Effect service, in its own client span
 * (`sealant.daemon.<method>`) so the daemon's `sealantd.control.<method>` span continues the trace,
 * and failing on the typed `SealantError` channel. The service aborts the request when the fiber is
 * interrupted and closes a channel an answer opens after that.
 */
const daemonCall =
  (connection: ControlConnection, operation: SealantOperation) =>
  <A, R>(request: Effect.Effect<A, RuntimeClientError, R>): Effect.Effect<A, SealantError, R> =>
    Effect.withSpan(
      Effect.mapError(request, fromClientError(connection, operation)),
      `sealant.daemon.${snakeCaseOperation(operation)}`,
      {
        kind: "client",
        attributes: { "sealantd.method": operation },
        captureStackTrace: false,
      },
    );

/** A live control stream and the teardown operation owned by its enclosing Effect Scope. */
interface OpenTransport {
  readonly duplex: Duplex;
  readonly close: () => void;
}

const openUnixSocket = (socketPath: string) =>
  Effect.callback<OpenTransport, TransportError>((resume) => {
    const socket = createConnection(socketPath);

    const onConnect = () => {
      socket.off("error", onError);
      resume(
        Effect.succeed({
          duplex: socket,
          close: () => socket.destroy(),
        }),
      );
    };
    const onError = (cause: Error) => {
      socket.off("connect", onConnect);
      socket.destroy();
      resume(
        Effect.fail(
          new TransportError({
            operation: "open",
            message: cause.message,
            cause,
          }),
        ),
      );
    };

    socket.once("connect", onConnect);
    socket.once("error", onError);

    return Effect.sync(() => {
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.destroy();
    });
  });

const openDockerExec = (target: Extract<SealantTarget, { readonly kind: "docker-exec" }>) =>
  Effect.callback<OpenTransport, TransportError>((resume) => {
    const child = spawn(
      "docker",
      ["exec", "-i", target.containerId, "socat", "-", `UNIX-CONNECT:${target.socketPath}`],
      { stdio: ["pipe", "pipe", "pipe"] },
    );

    const onOpenError = (cause: Error) => {
      resume(
        Effect.fail(
          new TransportError({
            operation: "open",
            message: cause.message,
            cause,
          }),
        ),
      );
    };
    const onSpawn = () => {
      child.off("error", onOpenError);
      const duplex = Duplex.from({
        readable: child.stdout as NodeJS.ReadableStream,
        writable: child.stdin as NodeJS.WritableStream,
      });
      const close = () => {
        duplex.destroy();
        child.kill("SIGKILL");
      };
      child.on("error", () => duplex.destroy());
      child.on("exit", () => duplex.destroy());
      resume(Effect.succeed({ duplex, close }));
    };

    child.once("error", onOpenError);
    child.once("spawn", onSpawn);

    return Effect.sync(() => {
      child.off("error", onOpenError);
      child.off("spawn", onSpawn);
      child.kill("SIGKILL");
    });
  });

/**
 * Open a `wss://` control connection with client-certificate authentication. `createWebSocketStream`
 * yields a Duplex whose bytes are exactly the binary message payloads, so the daemon's framing is
 * untouched and `SealantClient.fromStream` works unchanged. Nothing about the handshake (or its
 * failure) is logged here beyond the error message — TLS material never leaves this closure.
 */
/**
 * Build the `ws` client for a websocket target: TLS material and the bearer header from the
 * target, plus whatever `prepare` minted for this one connection. Shared with the plain
 * (callback-style) transport so the two openers cannot drift on auth. Throws on an
 * unauthenticated target.
 */
/** A websocket target's client TLS material, read from the files it names. */
export interface ControlTlsFiles {
  readonly ca: Buffer;
  readonly cert: Buffer;
  readonly key: Buffer;
}

/** Reads the target's client TLS files, without blocking the event loop; none without TLS. */
export const readControlTls = async (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
): Promise<ControlTlsFiles | undefined> => {
  const tls = target.tls;
  if (tls === undefined) return undefined;
  const [ca, cert, key] = await Promise.all([
    readFile(tls.caPath),
    readFile(tls.certPath),
    readFile(tls.keyPath),
  ]);
  return { ca, cert, key };
};

export const createControlWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  material: WebSocketConnectMaterial | undefined,
  /** The target's TLS files (`readControlTls`), read before the connection opens. */
  tlsFiles: ControlTlsFiles | undefined,
): WebSocket => {
  const auth = material?.auth ?? target.auth;
  if (target.tls === undefined && auth === undefined) {
    throw new Error(
      "Refusing an unauthenticated websocket control connection: the target carries neither client TLS material nor a bearer token.",
    );
  }
  const tls = target.tls;
  if (tls !== undefined && tlsFiles === undefined) {
    throw new Error("The websocket target's TLS files were not read before connecting.");
  }
  const headers = {
    ...material?.headers,
    ...(auth === undefined ? {} : { authorization: `Bearer ${auth.bearerToken}` }),
  };
  const protocols = material?.protocols === undefined ? [] : [...material.protocols];
  return new WebSocket(material?.url ?? target.url, protocols, {
    ...(tls === undefined
      ? {}
      : {
          ...tlsFiles,
          ...(tls.servername === undefined ? {} : { servername: tls.servername }),
        }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
    rejectUnauthorized: true,
    perMessageDeflate: false,
    handshakeTimeout: 15_000,
  });
};

const openWebSocket = (target: Extract<SealantTarget, { readonly kind: "websocket" }>) =>
  Effect.gen(function* () {
    const material =
      target.prepare === undefined
        ? undefined
        : yield* target.prepare.pipe(
            Effect.mapError(
              (cause) =>
                new TransportError({
                  operation: "open",
                  message: `preparing the websocket connection failed: ${cause.message}`,
                  cause,
                }),
            ),
          );
    const tlsFiles = yield* Effect.tryPromise({
      try: () => readControlTls(target),
      catch: (cause) =>
        new TransportError({
          operation: "open",
          message: `reading the websocket connection's TLS files failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });
    return yield* connectWebSocket(target, material, tlsFiles);
  });

const connectWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  material: WebSocketConnectMaterial | undefined,
  tlsFiles: ControlTlsFiles | undefined,
) =>
  Effect.callback<OpenTransport, TransportError>((resume) => {
    let socket: WebSocket;
    try {
      socket = createControlWebSocket(target, material, tlsFiles);
    } catch (cause) {
      resume(
        Effect.fail(
          new TransportError({
            operation: "open",
            message: cause instanceof Error ? cause.message : String(cause),
            cause,
          }),
        ),
      );
      return Effect.void;
    }

    const onOpenError = (cause: Error) => {
      socket.off("open", onOpen);
      resume(
        Effect.fail(
          new TransportError({
            operation: "open",
            message: cause.message,
            cause,
          }),
        ),
      );
    };
    const onOpen = () => {
      socket.off("error", onOpenError);
      const duplex = createWebSocketStream(socket, { allowHalfOpen: false });
      const close = () => {
        duplex.destroy();
        socket.terminate();
      };
      resume(Effect.succeed({ duplex, close }));
    };
    // A refused upgrade keeps its status and the frontend's classified reason, which `ws` drops.
    const onRefused = (_request: unknown, response: IncomingMessage) => {
      socket.off("open", onOpen);
      socket.off("error", onOpenError);
      // terminate() aborts the handshake, which emits one error nobody else listens for.
      socket.on("error", () => undefined);
      let body = "";
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        response.destroy();
        socket.terminate();
        const status = response.statusCode ?? 0;
        const reason = refusalReason(body);
        resume(
          Effect.fail(
            new TransportError({
              operation: "open",
              message: `Unexpected server response: ${status}${reason === undefined ? "" : ` (${reason})`}`,
              cause: undefined,
              status,
              ...(reason === undefined ? {} : { reason }),
            }),
          ),
        );
      };
      const deadline = setTimeout(settle, 5_000);
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => {
        body += chunk;
        if (body.length > REFUSAL_BODY_LIMIT) settle();
      });
      response.once("end", settle);
      response.once("error", settle);
    };

    socket.once("error", onOpenError);
    socket.once("open", onOpen);
    socket.once("unexpected-response", onRefused);

    return Effect.sync(() => {
      socket.off("error", onOpenError);
      socket.off("open", onOpen);
      socket.off("unexpected-response", onRefused);
      socket.terminate();
    });
  });

const REFUSAL_BODY_LIMIT = 1024;

const refusalSchema = Schema.Struct({
  error: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)),
});

/** Only a classified reason code from a refusal body; never its free text. */
const refusalReason = (body: string): string | undefined => {
  if (body.length > REFUSAL_BODY_LIMIT) return undefined;
  try {
    return Option.getOrUndefined(Schema.decodeUnknownOption(refusalSchema)(JSON.parse(body)))
      ?.error;
  } catch {
    return undefined;
  }
};

const openTarget = (target: SealantTarget) => {
  switch (target.kind) {
    case "unix-socket":
      return openUnixSocket(target.socketPath);
    case "docker-exec":
      return openDockerExec(target);
    case "websocket":
      return openWebSocket(target);
    case "duplex":
      return target.open.pipe(
        Effect.mapError(
          (cause) =>
            new TransportError({
              operation: "open",
              message: cause.message,
              cause,
            }),
        ),
        Effect.map(
          (duplex): OpenTransport => ({
            duplex,
            close: () => {
              if (!duplex.destroyed) duplex.destroy();
            },
          }),
        ),
      );
  }
};

const controlTransport: SealantTransportService = {
  open: (target) =>
    Effect.acquireRelease(openTarget(target), ({ close }) => Effect.sync(close)).pipe(
      Effect.map(({ duplex }) => duplex),
    ),
};

/**
 * Live control transport: persisted host Unix sockets, docker-exec fallback, and sealantd's
 * secure WebSocket frontend. One layer for every runtime adapter.
 */
export const layerControlTransport: Layer.Layer<SealantTransport> = Layer.succeed(
  SealantTransport,
  controlTransport,
);

const toWireSessionMode = (mode: SealantSessionMode | undefined): WireSessionMode =>
  mode === "pipe" ? WireSessionMode.PIPE : WireSessionMode.PTY;

const fromWireSessionMode = (mode: WireSessionMode): SealantSessionMode =>
  mode === WireSessionMode.PIPE ? "pipe" : "pty";

type CommandResultOneof = CommandResult["result"];

/** A control command, as the runtime client's `request` takes it. */
type CommandInit = Parameters<SealantRuntimeClient["Service"]["request"]>[0];

/** Each result case a control command can answer with, and its value's type. */
type CommandResultValues = {
  [Result in CommandResultOneof as Result["case"] extends string
    ? Result["case"]
    : never]: Result["value"];
};

type CommandResultCase = keyof CommandResultValues;

/** Whether a command's result is the case the command answers with. */
const isResultCase = <Case extends CommandResultCase>(
  result: CommandResultOneof,
  expected: Case,
): result is CommandResultOneof & {
  readonly value: CommandResultValues[Case];
} => result.case === expected;

const toEnvVars = (env: Readonly<Record<string, string>> | undefined) =>
  Object.entries(env ?? {}).map(([key, value]) => ({ key, value }));

/** The connection a session's methods run over: the runtime client's services and its scope. */
interface SessionConnection {
  readonly daemon: SealantRuntimeClient["Service"];
  readonly events: SealantRuntimeEvents["Service"];
  readonly connection: ControlConnection;
  /** The connection's scope: channels a method opens for the caller to hold close with it. */
  readonly scope: Scope.Scope;
  /** The raw client's events, counted for `eventsReadThrough`. */
  readonly counted: ReturnType<typeof countedEvents<EventEnvelope>>;
}

/**
 * Builds the per-connection session handle over the runtime client's Effect services. Requests go
 * through `SealantRuntimeClient`, the spool through `SealantRuntimeEvents`; channels the caller
 * holds past the call (an attached exec, a forward) live in the connection's scope.
 */
const makeSession = ({
  daemon,
  events,
  connection,
  scope,
  counted,
}: SessionConnection): SealantSession => {
  const call = (operation: SealantOperation) => daemonCall(connection, operation);

  /** A control command with no method of its own, and the value of the result case it answers. */
  const requestResult = <Case extends CommandResultCase>(
    operation: SealantOperation,
    command: CommandInit,
    expect: Case,
  ): Effect.Effect<CommandResultValues[Case], SealantError> =>
    call(operation)(daemon.request(command)).pipe(
      Effect.flatMap((result) =>
        isResultCase(result, expect)
          ? Effect.succeed(result.value)
          : Effect.fail(
              new SealantUnexpectedError({
                operation,
                message: `${operation}: expected result ${expect}, got ${String(result.case)}`,
                cause: undefined,
              }),
            ),
      ),
    );

  /**
   * The session's journal window, from the daemon's session list: the journal's own first and next
   * sequences. (A `readSessionOutput` page names only where that page stops, which for a small page
   * is near the journal's start, not its tail.) A session the daemon no longer keeps answers its
   * `SESSION_NOT_FOUND` control error, as `readSessionOutput` does.
   */
  const sessionOutputWindow = (
    sessionId: string,
  ): Effect.Effect<SealantSessionOutputWindow, SealantError> =>
    call("listSessions")(daemon.listSessions()).pipe(
      Effect.flatMap((list) => {
        const summary = list.sessions.find((listed) => listed.sessionId === sessionId);
        if (summary === undefined) {
          return Effect.fail(
            new SealantControlError({
              operation: "readSessionOutput",
              code: WireControlErrorCode.SESSION_NOT_FOUND,
              message: `session ${sessionId} not found`,
            }),
          );
        }
        return Effect.succeed<SealantSessionOutputWindow>({
          firstAvailableSequence: summary.firstJournalSequence,
          nextSequence: summary.nextJournalSequence,
          ...(summary.state === WireSessionState.EXITED
            ? {
                exit: {
                  ...(summary.exitCode === undefined ? {} : { exitCode: summary.exitCode }),
                  ...(summary.signal === undefined ? {} : { signal: summary.signal }),
                },
              }
            : {}),
        });
      }),
    );

  /**
   * `followSessionOutput`: one attach from `fromSequence`, its frames read with the sequence
   * sealantd stamped on each (`channel.frames()`), so a record's sequence is the journal's own and
   * a gap is seen rather than renumbered over. The attachment is detached when the stream ends.
   */
  const followSessionOutput = (
    sessionId: string,
    fromSequence: bigint,
  ): Stream.Stream<SealantSessionOutput, SealantError | SealantSessionOutputCut> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const cut = (reason: string) => new SealantSessionOutputCut({ sessionId, reason });
        const { result, channel } = yield* call("attachSession")(
          daemon.attachSession(sessionId, { fromSequence }),
        );
        const records = Stream.fromAsyncIterable(
          channel.frames(),
          channelError(connection, "attachSession"),
        ).pipe(journalRecords(fromSequence, result.startSequence));
        // The iterator ends on the daemon's StreamEnd, a local teardown or a lost connection; only
        // an End with no error says the leader exited with every record sent.
        const end = Stream.fromEffect(
          Effect.suspend(() => {
            const close = channel.closeCause;
            if (close?.kind !== "remote") {
              return Effect.fail(cut("the attach channel closed before the session ended"));
            }
            if (close.end.error !== undefined) return Effect.fail(cut(close.end.error));
            return Effect.succeed<SealantSessionOutput>({
              kind: "exited",
              ...(close.end.exitCode === undefined ? {} : { exitCode: close.end.exitCode }),
              ...(close.end.signal === undefined ? {} : { signal: close.end.signal }),
            });
          }),
        );
        return Stream.concat(records, end);
      }),
    );

  /** Each forward's own scope, inside the connection's: `closeForward` closes it early. */
  const forwards = new Map<string, Scope.Closeable>();

  return {
    // `health`/`capabilities` are round-trip control requests that fail when the connection drops
    // (e.g. a flaky docker-exec bridge); the failure lands on the typed `SealantError` channel, so
    // a caller can retry it.
    health: call("health")(daemon.health()),

    capabilities: call("capabilities")(daemon.getCapabilities()),

    exec: (options) =>
      call("exec")(
        daemon.exec({
          executable: options.executable,
          ...(options.args === undefined ? {} : { args: [...options.args] }),
          ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options.timeoutMillis === undefined ? {} : { timeoutMillis: options.timeoutMillis }),
          ...(options.background === undefined ? {} : { background: options.background }),
          ...(options.user === undefined ? {} : { user: options.user }),
        }),
      ),

    writeStdin: (processId, data) => call("writeStdin")(daemon.writeStdin(processId, data)),

    closeStdin: (processId) =>
      call("closeStdin")(daemon.request({ case: "closeStdin", value: { processId } })).pipe(
        Effect.asVoid,
      ),

    signalProcess: (processId, signal) =>
      call("signalProcess")(daemon.signalProcess(processId, signal)),

    signalSession: (sessionId, signal) =>
      call("signalSession")(daemon.signalSession(sessionId, signal)),

    openSession: (options) =>
      call("openSession")(
        daemon.openSession({
          ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
          ...(options.shell === undefined ? {} : { shell: options.shell }),
          ...(options.args === undefined ? {} : { args: [...options.args] }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          env: toEnvVars(options.env),
          cols: options.cols,
          rows: options.rows,
          ...(options.term === undefined ? {} : { term: options.term }),
          mode: toWireSessionMode(options.mode),
          ...(options.user === undefined ? {} : { user: options.user }),
        }),
      ).pipe(
        Effect.map((value) => ({
          sessionId: value.sessionId,
          processId: value.processId,
          pid: value.pid,
        })),
      ),

    closeSession: (sessionId) => call("closeSession")(daemon.closeSession(sessionId)),

    resizePty: (sessionId, cols, rows) =>
      call("resizePty")(daemon.resizePty(sessionId, cols, rows)),

    listSessions: call("listSessions")(daemon.listSessions()).pipe(
      Effect.map((value) =>
        value.sessions.map((s) => ({
          sessionId: s.sessionId,
          processId: s.processId,
          pid: s.pid,
          cols: s.cols,
          rows: s.rows,
          mode: fromWireSessionMode(s.mode),
          ...(s.executionId === undefined ? {} : { executionId: s.executionId }),
        })),
      ),
    ),

    writeSessionInput: (sessionId, data) =>
      call("writeSessionInput")(daemon.writeStdin({ sessionId }, data)),

    sessionOutputWindow,

    followSessionOutput,

    // The process's channels stay open for its `output` and `exit`, so they close with the
    // connection rather than with this call.
    execAttached: (options) =>
      call("execAttached")(
        daemon.execAttached({
          executable: options.executable,
          ...(options.args === undefined ? {} : { args: [...options.args] }),
          ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options.timeoutMillis === undefined ? {} : { timeoutMillis: options.timeoutMillis }),
        }),
      ).pipe(
        Scope.provide(scope),
        Effect.map(
          ({ result, channel }): SealantAttachedProcess => ({
            processId: result.processId,
            output: Stream.fromAsyncIterable(channel, channelError(connection, "execAttached")),
            exit: Effect.promise(() => channel.closed).pipe(
              Effect.flatMap((closed) =>
                closed.kind === "remote"
                  ? Effect.succeed({
                      exitCode: closed.end.exitCode,
                      signal: closed.end.signal,
                      error: closed.end.error,
                    })
                  : Effect.fail(
                      channelError(
                        connection,
                        "execAttached",
                      )(
                        closed.kind === "error"
                          ? closed.error
                          : new Error("The attached process's channel was closed here."),
                      ),
                    ),
              ),
            ),
          }),
        ),
      ),

    // A forward lives in a scope of its own inside the connection's: the connection closing ends
    // it, and `closeForward` ends it early.
    openForward: (port, host, protocol) =>
      Effect.gen(function* () {
        const forwardScope = yield* Scope.fork(scope);
        const { result, channel } = yield* call("openForward")(
          daemon.openForward({
            host: host ?? "127.0.0.1",
            port,
            protocol: protocol ?? "tcp",
          }),
        ).pipe(
          Scope.provide(forwardScope),
          Effect.onError((cause) => Scope.close(forwardScope, Exit.failCause(cause))),
        );
        forwards.set(result.channelId, forwardScope);
        return { channelId: result.channelId, channel };
      }),

    // Closing a forward this connection does not hold, or no longer holds, has nothing to do.
    closeForward: (channelId) =>
      Effect.suspend(() => {
        const forwardScope = forwards.get(channelId);
        if (forwardScope === undefined) return Effect.void;
        forwards.delete(channelId);
        return Scope.close(forwardScope, Exit.void);
      }),

    bindMount: (mountPath, subpath) => call("bindMount")(daemon.bindMount(mountPath, subpath)),

    captureFlush: (flush) =>
      requestResult(
        "captureFlush",
        { case: "captureFlush", value: captureFlushArgs(flush) },
        "captureStatus",
      ).pipe(Effect.map(captureFlushReportFromWire)),

    captureStatus: () =>
      requestResult("captureStatus", { case: "captureStatus", value: {} }, "captureStatus").pipe(
        Effect.map(captureFlushReportFromWire),
      ),

    captureReplan: () =>
      requestResult("captureReplan", { case: "captureReplan", value: {} }, "captureReplanned").pipe(
        Effect.map(captureReplanReportFromWire),
      ),

    dotfilesApply: (args) =>
      requestResult(
        "dotfilesApply",
        {
          case: "dotfilesApply",
          value: {
            user: args.user,
            ...(args.repository === undefined
              ? {}
              : {
                  repository: {
                    url: args.repository.url,
                    ...(args.repository.reference === undefined
                      ? {}
                      : { reference: args.repository.reference }),
                    ...(args.repository.manager === undefined
                      ? {}
                      : { manager: args.repository.manager }),
                    ...(args.repository.target === undefined
                      ? {}
                      : { target: args.repository.target }),
                    bootstrap: args.repository.bootstrap,
                    ...(args.repository.bootstrapCommand === undefined
                      ? {}
                      : { bootstrapCommand: args.repository.bootstrapCommand }),
                  },
                }),
            ...(args.archiveDir === undefined ? {} : { archiveDir: args.archiveDir }),
            ...(args.executionId === undefined ? {} : { executionId: args.executionId }),
          },
        },
        "dotfilesApplied",
      ).pipe(
        Effect.map(
          (applied) =>
            ({
              user: applied.user,
              home: applied.home,
              ...(applied.bootstrap === undefined
                ? {}
                : {
                    bootstrap: {
                      processId: applied.bootstrap.processId,
                      pid: applied.bootstrap.pid,
                    },
                  }),
            }) satisfies SealantDotfilesApplied,
        ),
      ),

    shutdown: (graceMillis) => call("shutdown")(daemon.shutdown(graceMillis)),

    // The session reads the client's events through `countedEvents`, which counts what every run
    // yielded for `eventsReadThrough`. Each run takes a client iterator of its own, and the run's
    // end returns only that one, so a connection that waits for one exec's exit and then another's
    // (a launch writing credential files) reads both. `Stream.fromAsyncIterable` pulls one event per
    // `next()` (the iterator is the backpressure boundary). Iterator exhaustion (after the client
    // closes) is normal completion.
    events: Stream.fromAsyncIterable(counted.events, channelError(connection, "events")),

    replaySpooledEvents: call("replaySpooledEvents")(events.replaySpooledEvents()),

    claimSpooledEvents: (options) =>
      call("claimSpooledEvents")(
        events.claimSpooledEvents(options?.liveAck === true ? { liveAck: true } : undefined),
      ),

    ackSpooledEvents: call("ackSpooledEvents")(events.ackSpooledEvents()),

    ackLiveEvents: (throughSequence) =>
      call("ackLiveEvents")(events.ackLiveEvents(throughSequence)),

    eventsReadThrough: counted.readThrough,

    closed: Effect.promise(() => connection.closed),
  };
};

/** A forward the daemon opened for a session other than its owner is closed and refused. */
const refuseUnboundForward = <
  Opened extends {
    readonly channel: Channel;
    readonly result: { readonly boundSessionId?: string | undefined };
  },
>(
  opened: Opened,
  ownerSessionId: string | undefined,
) =>
  ownerSessionId === undefined || opened.result.boundSessionId === ownerSessionId
    ? Effect.succeed(opened)
    : Effect.sync(() => opened.channel.destroy()).pipe(
        Effect.andThen(Effect.fail(new SealantForwardBindingUnsupported({ ownerSessionId }))),
      );

const makeSealantRuntime = (transport: SealantTransportService): SealantRuntimeService => ({
  connect: (target, options) =>
    Effect.withSpan(
      Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan("sealant.daemon.transport", target.kind);
        const duplex = yield* transport.open(target);
        const connection = watchConnection(duplex);

        // Acquire the client over the transport; release closes it (and lets the transport
        // finalizer kill the child). Resource-safe regardless of how the scope unwinds. Requests
        // made through the Effect service carry the calling fiber's span as their trace context, or
        // none with telemetry off (`Tracer.DisablePropagation`).
        const client = yield* Effect.acquireRelease(
          Effect.sync(() =>
            SealantClient.fromStream(duplex, {
              traceContext: effectTraceContext,
              outputWindowBytes: SEALANTD_OUTPUT_WINDOW_BYTES,
              muteEvents: options?.muteEvents === true,
            }),
          ),
          (c) => Effect.sync(() => c.close()),
        );
        const services = fromClient(client);

        return makeSession({
          daemon: Context.get(services, SealantRuntimeClient),
          events: Context.get(services, SealantRuntimeEvents),
          connection,
          scope: yield* Effect.scope,
          counted: countedEvents(client),
        });
      }),
      "sealant.daemon.connect",
      { kind: "client", captureStackTrace: false },
    ),

  openForwardConnection: (target, options) =>
    Effect.gen(function* () {
      const duplex = yield* transport.open(target);
      const connection = watchConnection(duplex);
      const { ownerSessionId } = options;
      const { channel, result } = yield* Effect.acquireRelease(
        // A forward-only connection has no `SealantClient`, so no Effect service: it is opened
        // directly over the transport. It takes no signal; an interrupted open is ended by closing
        // the transport it owns, which the scope does.
        Effect.withSpan(
          Effect.tryPromise({
            try: () => openForwardConnection(duplex, { ...options, protocol: "tcp" }),
            catch: channelError(connection, "openForward"),
          }),
          "sealant.daemon.open_forward",
          {
            kind: "client",
            attributes: { "sealantd.method": "openForward" },
            captureStackTrace: false,
          },
        ).pipe(Effect.flatMap((opened) => refuseUnboundForward(opened, ownerSessionId))),
        (opened) => Effect.sync(() => opened.channel.destroy()),
        { interruptible: true },
      );
      const bound: SealantForwardBound =
        result.boundSessionId === undefined
          ? { kind: "port" }
          : { kind: "session", daemonSessionId: result.boundSessionId };
      return { channel, bound };
    }),
});

/**
 * Live `SealantRuntime` layer. Requires a `SealantTransport` in context (e.g.
 * `layerControlTransport`); the transport is resolved once here, so tests can bring their own.
 */
export const make: Effect.Effect<SealantRuntime["Service"], never, SealantTransport> = Effect.gen(
  function* () {
    const transport = yield* SealantTransport;

    return makeSealantRuntime(transport);
  },
);

export const layerNoDeps: Layer.Layer<SealantRuntime, never, SealantTransport> = Layer.effect(
  SealantRuntime,
  make,
);

/** The runtime service wired to the live control transport, which stays hidden behind it. */
export const layer: Layer.Layer<SealantRuntime> = layerNoDeps.pipe(
  Layer.provide(layerControlTransport),
);
