import { spawn } from "node:child_process";
import net from "node:net";
import { Duplex } from "node:stream";

import { Effect } from "effect";
import { createWebSocketStream } from "ws";

import * as SealantRuntimeLayer from "./runtime/layer.js";
import { type SealantTarget, type WebSocketConnectMaterial } from "./runtime/service.js";

/*
Plain (non-Effect) control transport over a `SealantTarget`.

Two consumers drive sealantd control connections with different lifecycles:

  - The control plane (worker, API) composes Effect programs and uses the scoped
    `SealantTransport` service in `runtime.ts`.
  - Callback-style hosts — the SSH gateway's ssh2 server first among them — hold one long-lived
    connection per client and need a bare Duplex plus an idempotent close, with connect failures
    surfacing as stream errors rather than a failed Effect.

This file is the single home of the callback-style openers so a transport for a new runtime is
added HERE and in `runtime.ts`'s scoped openers, side by side — never re-implemented in an app.
The mechanics per target kind:

  (a) docker-exec + socat — `docker exec` runs as root, satisfying the daemon's `SO_PEERCRED` uid
      gate with no allowlist change. One spawn per connection; no `-t`, a PTY would mangle the
      binary framing. The child is SIGKILLed on close so the daemon observes the disconnect and
      tears down all of this connection's channels.

  (b) bind-mounted unix socket — the adapter bind-mounted the daemon's socket dir to a host path;
      connect directly with `net.connect`. Requires the daemon to allow this host uid
      (`SEALANT_ALLOWED_PEER_UIDS`).

  (c) secure WebSocket — sealantd's `wss://…/control` frontend carries the identical framed byte
      stream as binary messages; mutual TLS authenticates both sides. Nothing about the TLS
      material is logged. A target with `prepare` (per-connection proxy material, minted
      asynchronously) gets a deferred Duplex: writes queue until the upgrade completes, so the
      synchronous `openControlTransport` contract these hosts rely on is unchanged.
*/

/** A live transport: the byte stream plus an idempotent teardown that drops the daemon connection. */
export interface ControlTransport {
  /** Length-prefixed protobuf control frames flow over this Duplex. */
  readonly stream: Duplex;
  /** Tear the transport down (kills the bridge child / destroys the socket). Safe to call twice. */
  readonly close: () => void;
}

const openDockerExec = (target: {
  readonly containerId: string;
  readonly socketPath: string;
}): ControlTransport => {
  const child = spawn(
    "docker",
    ["exec", "-i", target.containerId, "socat", "-", `UNIX-CONNECT:${target.socketPath}`],
    { stdio: ["pipe", "pipe", "pipe"] },
  );

  const stream = Duplex.from({
    readable: child.stdout as NodeJS.ReadableStream,
    writable: child.stdin as NodeJS.WritableStream,
  });

  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    stream.destroy();
    child.kill("SIGKILL");
  };

  // A bridge child that dies (socat connect failure, daemon gone) must surface as a stream end so
  // the client fails its pending requests/channels rather than hanging.
  child.on("exit", () => {
    stream.destroy();
  });
  child.on("error", (error) => {
    stream.destroy(error);
  });

  return { stream, close };
};

const openUnixSocket = (target: { readonly socketPath: string }): ControlTransport => {
  const socket = net.createConnection(target.socketPath);
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    socket.destroy();
  };
  return { stream: socket, close };
};

const connectWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  material: WebSocketConnectMaterial | undefined,
  tlsFiles: SealantRuntimeLayer.ControlTlsFiles | undefined,
): ControlTransport => {
  const socket = SealantRuntimeLayer.createControlWebSocket(target, material, tlsFiles);
  const stream = createWebSocketStream(socket, { allowHalfOpen: false });
  let closed = false;
  const close = () => {
    if (closed) {
      return;
    }
    closed = true;
    stream.destroy();
    socket.terminate();
  };
  return { stream, close };
};

/**
 * A transport whose inner connection arrives later (after `prepare` resolves). Writes queue in
 * order until then; reads, end, errors and close propagate from the inner stream once it exists.
 * A close before the inner connection arrives abandons its preparation and discards it on arrival.
 */
const deferredTransport = (
  pending: Promise<ControlTransport>,
  abandon: () => void,
): ControlTransport => {
  let inner: ControlTransport | undefined;
  let closed = false;
  const queuedWrites: Array<{ chunk: Buffer; callback: (error?: Error | null) => void }> = [];
  let queuedFinal: ((error?: Error | null) => void) | undefined;

  const stream = new Duplex({
    read() {
      inner?.stream.resume();
    },
    write(chunk: Buffer, _encoding, callback) {
      if (inner === undefined) {
        queuedWrites.push({ chunk, callback });
        return;
      }
      inner.stream.write(chunk, callback);
    },
    final(callback) {
      if (inner === undefined) {
        queuedFinal = callback;
        return;
      }
      inner.stream.end(callback);
    },
    destroy(error, callback) {
      closed = true;
      if (inner === undefined) abandon();
      inner?.close();
      callback(error);
    },
  });

  const attach = async (): Promise<void> => {
    let transport: ControlTransport;
    try {
      transport = await pending;
    } catch (error: unknown) {
      stream.destroy(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    if (closed) {
      transport.close();
      return;
    }
    inner = transport;
    transport.stream.on("data", (chunk: Buffer) => {
      if (!stream.push(chunk)) {
        transport.stream.pause();
      }
    });
    transport.stream.on("end", () => stream.push(null));
    transport.stream.on("error", (error: Error) => stream.destroy(error));
    transport.stream.on("close", () => stream.destroy());
    for (const queued of queuedWrites.splice(0)) {
      transport.stream.write(queued.chunk, queued.callback);
    }
    if (queuedFinal !== undefined) {
      transport.stream.end(queuedFinal);
    }
  };
  void attach();

  return { stream, close: () => stream.destroy() };
};

/**
 * Runs a target's `prepare` for a callback host, on the services that host captured once from its
 * Effect owner (`hostBridge`: its logger, tracer and spans), until `signal` aborts it.
 */
export type PrepareRunner = <A, E>(effect: Effect.Effect<A, E>, signal: AbortSignal) => Promise<A>;

/** What a callback host hands the opener. */
export interface ControlTransportOptions {
  readonly runPrepare: PrepareRunner;
}

const openWebSocket = (
  target: Extract<SealantTarget, { readonly kind: "websocket" }>,
  options: ControlTransportOptions,
): ControlTransport => {
  const prepare = target.prepare;
  if (prepare === undefined && target.tls === undefined) {
    return connectWebSocket(target, undefined, undefined);
  }
  // The runtime owner may refresh explicit daemon authority. The shared opener validates it
  // after preparation and still refuses headers alone before any socket is created. The material's
  // effect runs on the host's captured services, and closing the transport before it arrives
  // interrupts it.
  // The TLS files are read without blocking the event loop, beside the preparation.
  const preparing = new AbortController();
  return deferredTransport(
    Promise.all([
      prepare === undefined ? undefined : options.runPrepare(prepare, preparing.signal),
      SealantRuntimeLayer.readControlTls(target),
    ]).then(([material, tlsFiles]) => connectWebSocket(target, material, tlsFiles)),
    () => preparing.abort(),
  );
};

/** Open the control transport for a resolved target, preferring the bind-mounted fast path. */
export const openControlTransport = (
  target: SealantTarget,
  options: ControlTransportOptions,
): ControlTransport => {
  switch (target.kind) {
    case "unix-socket":
      return openUnixSocket(target);
    case "docker-exec":
      return openDockerExec(target);
    case "websocket":
      return openWebSocket(target, options);
    case "duplex":
      throw new Error("Duplex control targets require the Effect SealantRuntime transport.");
  }
};
