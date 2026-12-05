import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { createConnection } from "node:net";
import { Duplex } from "node:stream";

import {
  openForwardConnection,
  SealantClient,
  SealantError as SdkSealantError,
  type Channel,
  type RequestOptions,
} from "@sealant/runtime-client";
import { effectTraceContext } from "@sealant/runtime-client/effect";
import {
  CaptureFlushKind as WireCaptureFlushKind,
  ControlErrorCode as WireControlErrorCode,
  SessionMode as WireSessionMode,
  SessionState as WireSessionState,
  type CommandResult,
} from "@sealant/runtime-protocol";
import { Effect, Layer, Option, Schema, Stream } from "effect";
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
 * Recognizes the SDK's `SealantError`. Prefers `instanceof`, but falls back to a structural check
 * (an `Error` named `SealantError` carrying a numeric `code`) so the typed control error survives a
 * module-instance boundary — e.g. a bundler/test runner that loads `@sealant/runtime-client` twice,
 * which would otherwise defeat `instanceof` across realms.
 */
const isSdkSealantError = (
  cause: unknown,
): cause is { readonly code: number; readonly message: string; readonly detailJson?: string } => {
  if (cause instanceof SdkSealantError) {
    return true;
  }

  return (
    cause instanceof Error &&
    cause.name === "SealantError" &&
    "code" in cause &&
    typeof cause.code === "number"
  );
};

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

/** Maps a rejection from the SDK boundary onto the typed `SealantError` channel. */
const mapSealantError = (
  connection: ControlConnection,
  operation: SealantOperation,
  cause: unknown,
): SealantError => {
  if (
    cause instanceof TransportError ||
    cause instanceof SealantControlError ||
    cause instanceof SealantUnexpectedError
  ) {
    return cause;
  }

  if (isSdkSealantError(cause)) {
    return new SealantControlError({
      operation,
      code: cause.code,
      message: cause.message,
      ...(cause.detailJson === undefined ? {} : { detailJson: cause.detailJson }),
    });
  }

  if (connection.lost()) {
    return new TransportError({
      operation,
      message: "The control connection closed before the daemon answered.",
      cause,
    });
  }

  return new SealantUnexpectedError({
    operation,
    message: cause instanceof Error ? cause.message : `${operation} failed.`,
    cause,
  });
};

/** `openSession` -> `open_session`: span names are lower-case (the telemetry contract). */
const snakeCaseOperation = (operation: string): string =>
  operation.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/**
 * One request to sealantd, made in its own client span (`sealant.daemon.<method>`) so the daemon's
 * `sealantd.control.<method>` span continues the trace, and failing on the typed `SealantError`
 * channel. Interrupting the fiber aborts the request: the client stops waiting, and a channel an
 * answer opens after that is closed. sealantd may still carry out a request already sent.
 */
const daemonRequest = <A>(
  connection: ControlConnection,
  operation: SealantOperation,
  send: (request: RequestOptions) => Promise<A>,
): Effect.Effect<A, SealantError> =>
  Effect.withSpan(
    Effect.tryPromise({
      // The trace is read here, on the calling fiber: a channel opener awaits before it sends,
      // when the client's own hook would find no fiber.
      try: (signal) => {
        const trace = effectTraceContext();
        return send(trace === undefined ? { signal } : { signal, trace });
      },
      catch: (cause) => mapSealantError(connection, operation, cause),
    }),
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
export const createControlWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  material: WebSocketConnectMaterial | undefined,
): WebSocket => {
  const auth = material?.auth ?? target.auth;
  if (target.tls === undefined && auth === undefined) {
    throw new Error(
      "Refusing an unauthenticated websocket control connection: the target carries neither client TLS material nor a bearer token.",
    );
  }
  const tls = target.tls;
  const headers = {
    ...material?.headers,
    ...(auth === undefined ? {} : { authorization: `Bearer ${auth.bearerToken}` }),
  };
  const protocols = material?.protocols === undefined ? [] : [...material.protocols];
  return new WebSocket(material?.url ?? target.url, protocols, {
    ...(tls === undefined
      ? {}
      : {
          ca: readFileSync(tls.caPath),
          cert: readFileSync(tls.certPath),
          key: readFileSync(tls.keyPath),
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
        : yield* Effect.tryPromise({
            try: target.prepare,
            catch: (cause) =>
              new TransportError({
                operation: "open",
                message: `preparing the websocket connection failed: ${cause instanceof Error ? cause.message : String(cause)}`,
                cause,
              }),
          });
    return yield* connectWebSocket(target, material);
  });

const connectWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  material: WebSocketConnectMaterial | undefined,
) =>
  Effect.callback<OpenTransport, TransportError>((resume) => {
    let socket: WebSocket;
    try {
      socket = createControlWebSocket(target, material);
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
export const layerControlTransport: Layer.Layer<SealantTransport, never, never> = Layer.succeed(
  SealantTransport,
  controlTransport,
);

const toWireSessionMode = (mode: SealantSessionMode | undefined): WireSessionMode =>
  mode === "pipe" ? WireSessionMode.PIPE : WireSessionMode.PTY;

const fromWireSessionMode = (mode: WireSessionMode): SealantSessionMode =>
  mode === WireSessionMode.PIPE ? "pipe" : "pty";

/**
 * Drives a raw control command through the SDK's low-level `request()` and unwraps the outcome.
 * The session lifecycle commands (openSession/resizePty/closeSession/listSessions) have no typed
 * SDK sugar yet, so this mirrors the unwrap the SDK's typed methods perform internally: a daemon
 * `error` outcome becomes a `SealantControlError`, and a result-case mismatch is unexpected.
 */
type CommandResultOneof = CommandResult["result"];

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
): result is CommandResultOneof & { readonly value: CommandResultValues[Case] } =>
  result.case === expected;

/** Sends a control command and answers its result, throwing its control error or a lost outcome. */
const sendCommand = async (
  client: SealantClient,
  operation: SealantOperation,
  command: Parameters<SealantClient["request"]>[0],
  request: RequestOptions,
): Promise<CommandResultOneof> => {
  const response = await client.request(command, request);
  const outcome = response.outcome?.outcome;
  if (outcome?.case === "error") {
    const error = outcome.value;
    throw new SealantControlError({
      operation,
      code: error.code,
      message: error.message || `control error (${String(error.code)})`,
      ...(error.detailJson === undefined || error.detailJson === ""
        ? {}
        : { detailJson: error.detailJson }),
    });
  }
  if (outcome?.case !== "ok") {
    throw new Error(`${operation}: control response had no outcome`);
  }
  return outcome.value.result;
};

/** A control command that answers nothing but success. */
const requestAck = (
  client: SealantClient,
  connection: ControlConnection,
  operation: SealantOperation,
  command: Parameters<SealantClient["request"]>[0],
): Effect.Effect<void, SealantError> =>
  daemonRequest(connection, operation, (request) =>
    sendCommand(client, operation, command, request),
  ).pipe(Effect.asVoid);

/** A control command and the value of the result case it answers with. */
const requestResult = <Case extends CommandResultCase>(
  client: SealantClient,
  connection: ControlConnection,
  operation: SealantOperation,
  command: Parameters<SealantClient["request"]>[0],
  expect: Case,
): Effect.Effect<CommandResultValues[Case], SealantError> =>
  daemonRequest(connection, operation, async (request) => {
    const result = await sendCommand(client, operation, command, request);
    if (!isResultCase(result, expect)) {
      throw new Error(`${operation}: expected result ${expect}, got ${String(result.case)}`);
    }
    return result.value;
  });

const toEnvVars = (env: Readonly<Record<string, string>> | undefined) =>
  Object.entries(env ?? {}).map(([key, value]) => ({ key, value }));

/**
 * The session's journal window, from the daemon's session list: the journal's own first and next
 * sequences. (A `readSessionOutput` page names only where that page stops, which for a small page
 * is near the journal's start, not its tail.) A session the daemon no longer keeps answers its
 * `SESSION_NOT_FOUND` control error, as `readSessionOutput` does.
 */
const readSessionOutputWindow = (
  client: SealantClient,
  connection: ControlConnection,
  sessionId: string,
): Effect.Effect<SealantSessionOutputWindow, SealantError> =>
  requestResult(
    client,
    connection,
    "listSessions",
    { case: "listSessions", value: {} },
    "sessionList",
  ).pipe(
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
 * sealantd stamped on each (`channel.frames()`), so a record's sequence is the journal's own and a
 * gap is seen rather than renumbered over.
 */
const followSessionOutput = (
  client: SealantClient,
  connection: ControlConnection,
  sessionId: string,
  fromSequence: bigint,
): Stream.Stream<SealantSessionOutput, SealantError | SealantSessionOutputCut> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const cut = (reason: string) => new SealantSessionOutputCut({ sessionId, reason });
      const { result, channel } = yield* daemonRequest(connection, "attachSession", (request) =>
        client.attachSession(sessionId, { fromSequence }, request),
      );
      const records = Stream.fromAsyncIterable(channel.frames(), (cause) =>
        mapSealantError(connection, "attachSession", cause),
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

/** Builds the per-connection session handle around a connected `SealantClient`. */
const makeSession = (
  client: SealantClient,
  connection: ControlConnection,
  counted = countedEvents(client),
): SealantSession => ({
  // `health`/`capabilities` are round-trip control requests that REJECT when the connection drops
  // (e.g. a flaky docker-exec bridge); the rejection lands on the typed `SealantError` channel, so a
  // caller can retry it.
  health: daemonRequest(connection, "health", (request) => client.health(request)),

  capabilities: daemonRequest(connection, "capabilities", (request) =>
    client.getCapabilities(request),
  ),

  exec: (options) =>
    daemonRequest(connection, "exec", (request) =>
      client.exec(
        {
          executable: options.executable,
          ...(options.args === undefined ? {} : { args: [...options.args] }),
          ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
          ...(options.timeoutMillis === undefined ? {} : { timeoutMillis: options.timeoutMillis }),
          ...(options.background === undefined ? {} : { background: options.background }),
          ...(options.user === undefined ? {} : { user: options.user }),
        },
        request,
      ),
    ),

  writeStdin: (processId, data) =>
    daemonRequest(connection, "writeStdin", (request) =>
      client.writeStdin(processId, data, request),
    ),

  closeStdin: (processId) =>
    requestAck(client, connection, "closeStdin", { case: "closeStdin", value: { processId } }),

  signalProcess: (processId, signal) =>
    daemonRequest(connection, "signalProcess", (request) =>
      client.signalProcess(processId, signal, request),
    ),

  signalSession: (sessionId, signal) =>
    daemonRequest(connection, "signalSession", (request) =>
      client.signalSession(sessionId, signal, request),
    ),

  openSession: (options) =>
    daemonRequest(connection, "openSession", (request) =>
      client.openSession(
        {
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
        },
        request,
      ),
    ).pipe(
      Effect.map((value) => ({
        sessionId: value.sessionId,
        processId: value.processId,
        pid: value.pid,
      })),
    ),

  closeSession: (sessionId) =>
    requestAck(client, connection, "closeSession", {
      case: "closeSession",
      value: { sessionId },
    }),

  resizePty: (sessionId, cols, rows) =>
    requestAck(client, connection, "resizePty", {
      case: "resizePty",
      value: { sessionId, cols, rows },
    }),

  listSessions: requestResult(
    client,
    connection,
    "listSessions",
    { case: "listSessions", value: {} },
    "sessionList",
  ).pipe(
    Effect.map((value) => {
      return value.sessions.map((s) => ({
        sessionId: s.sessionId,
        processId: s.processId,
        pid: s.pid,
        cols: s.cols,
        rows: s.rows,
        mode: fromWireSessionMode(s.mode),
        ...(s.executionId === undefined ? {} : { executionId: s.executionId }),
      }));
    }),
  ),

  writeSessionInput: (sessionId, data) =>
    daemonRequest(connection, "writeSessionInput", (request) =>
      client.writeSessionInput(sessionId, data, request),
    ),

  sessionOutputWindow: (sessionId) => readSessionOutputWindow(client, connection, sessionId),

  followSessionOutput: (sessionId, fromSequence) =>
    followSessionOutput(client, connection, sessionId, fromSequence),

  execAttached: (options) =>
    daemonRequest(connection, "execAttached", (request) =>
      client.execAttached(
        {
          executable: options.executable,
          ...(options.args === undefined ? {} : { args: [...options.args] }),
          ...(options.executionId === undefined ? {} : { executionId: options.executionId }),
          ...(options.sessionId === undefined ? {} : { sessionId: options.sessionId }),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.timeoutMillis === undefined ? {} : { timeoutMillis: options.timeoutMillis }),
        },
        request,
      ),
    ).pipe(
      Effect.map(
        ({ result, channel }): SealantAttachedProcess => ({
          processId: result.processId,
          output: Stream.fromAsyncIterable(channel, (cause) =>
            mapSealantError(connection, "execAttached", cause),
          ),
          exit: Effect.promise(() => channel.closed).pipe(
            Effect.flatMap((closed) =>
              closed.kind === "remote"
                ? Effect.succeed({
                    exitCode: closed.end.exitCode,
                    signal: closed.end.signal,
                    error: closed.end.error,
                  })
                : Effect.fail(
                    mapSealantError(
                      connection,
                      "execAttached",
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

  openForward: (port, host, protocol) =>
    daemonRequest(connection, "openForward", (request) =>
      client.openForward({ host: host ?? "127.0.0.1", port, protocol: protocol ?? "tcp" }, request),
    ).pipe(Effect.map(({ result, channel }) => ({ channelId: result.channelId, channel }))),

  closeForward: (channelId) =>
    daemonRequest(connection, "closeForward", (request) => client.closeForward(channelId, request)),
  bindMount: (mountPath, subpath) =>
    daemonRequest(connection, "bindMount", (request) =>
      client.bindMount(mountPath, subpath, request),
    ),
  // The typed client has no wrapper for the capture commands; `request` is their generic seam.
  captureFlush: (flush) =>
    requestResult(
      client,
      connection,
      "captureFlush",
      { case: "captureFlush", value: captureFlushArgs(flush) },
      "captureStatus",
    ).pipe(Effect.map(captureFlushReportFromWire)),
  captureStatus: () =>
    requestResult(
      client,
      connection,
      "captureStatus",
      { case: "captureStatus", value: {} },
      "captureStatus",
    ).pipe(Effect.map(captureFlushReportFromWire)),
  captureReplan: () =>
    requestResult(
      client,
      connection,
      "captureReplan",
      { case: "captureReplan", value: {} },
      "captureReplanned",
    ).pipe(Effect.map(captureReplanReportFromWire)),

  dotfilesApply: (args) =>
    requestResult(
      client,
      connection,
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
      Effect.map((value) => {
        const applied = value;
        return {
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
        } satisfies SealantDotfilesApplied;
      }),
    ),

  shutdown: (graceMillis) =>
    daemonRequest(connection, "shutdown", (request) => client.shutdown(graceMillis, request)),

  // `Stream.fromAsyncIterable` pulls one event per `next()` (the SDK iterator is the backpressure
  // boundary). Iterator exhaustion (after `client.close()`) is normal completion; any throw is
  // remapped to the typed channel.
  events: Stream.fromAsyncIterable(counted.events, (cause) =>
    mapSealantError(connection, "events", cause),
  ),

  replaySpooledEvents: daemonRequest(connection, "replaySpooledEvents", (request) =>
    client.replaySpooledEvents(request),
  ),

  claimSpooledEvents: (options) =>
    daemonRequest(connection, "claimSpooledEvents", (request) =>
      client.claimSpooledEvents(
        options?.liveAck === true ? { ...request, liveAck: true } : request,
      ),
    ),

  ackSpooledEvents: daemonRequest(connection, "ackSpooledEvents", (request) =>
    client.ackSpooledEvents(request),
  ),

  ackLiveEvents: (throughSequence) =>
    daemonRequest(connection, "ackLiveEvents", (request) =>
      client.ackLiveEvents(throughSequence, request),
    ),

  eventsReadThrough: counted.readThrough,

  closed: Effect.promise(() => connection.closed),
});

/** Builds the runtime service around a resolved transport (captured once at layer construction). */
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

        // Acquire the SDK client over the transport; release closes it (and lets the transport
        // finalizer kill the child). Resource-safe regardless of how the scope unwinds.
        const client = yield* Effect.acquireRelease(
          // Each request carries the span it is made in (`sealant.daemon.<method>`), so the
          // daemon's `sealantd.control.<method>` span continues this trace. With telemetry off
          // (`Tracer.DisablePropagation`), none.
          Effect.sync(() =>
            SealantClient.fromStream(duplex, {
              traceContext: effectTraceContext,
              outputWindowBytes: SEALANTD_OUTPUT_WINDOW_BYTES,
              muteEvents: options?.muteEvents === true,
            }),
          ),
          (c) => Effect.sync(() => c.close()),
        );

        return makeSession(client, connection);
      }),
      "sealant.daemon.connect",
      { kind: "client", captureStackTrace: false },
    ),

  openForwardConnection: (target, options) =>
    Effect.gen(function* () {
      const duplex = yield* transport.open(target);
      const { ownerSessionId } = options;
      const { channel, result } = yield* Effect.acquireRelease(
        // `openForwardConnection` takes no signal: an interrupted open is ended by closing the
        // transport it owns, which the scope does.
        daemonRequest(watchConnection(duplex), "openForward", () =>
          openForwardConnection(duplex, { ...options, protocol: "tcp" }),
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
