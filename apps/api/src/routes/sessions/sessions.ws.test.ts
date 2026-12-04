/**
 * The attach socket over a real server: for a `pipe` session (an agent speaking a protocol over
 * stdio) and a `pty` session alike, it says first where the daemon's output journal stood, streams
 * the journal from the requested sequence, forwards input and signals, resizes only a terminal, ends with an explicit `end` frame
 * and a clean close when the session exits, and lets a `session:read` token watch but not type.
 * A socket held open on a user access token closes with 1008 when the token is revoked (on the
 * bus's event, or at the standing recheck when the event is lost) or expires, and no other socket
 * does. The service key is set before the dynamic import because runtime-env parses process.env at
 * module load.
 */
import { createServer, type Server } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import { ControlPlaneEventBusLayer, ControlPlaneEventBusTest } from "@sealant/db";
import type { SealantSessionOutput } from "@sealant/workspaces";
import { Context, Effect, Exit, Layer, Queue, Scope } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocket } from "ws";

import {
  DAEMON_SESSION_ID,
  daemonCalls,
  OWNER,
  session,
  sessionOutputServices,
  SESSION_ID,
  slowInput,
  tokenSecret,
  tokenStore,
  type DaemonCalls,
  type Served,
  type TokenStore,
} from "./session-output.fixture.js";

const SERVICE_KEY = "ws-attach-service-key";
process.env["SEALANT_SERVICE_KEYS"] = SERVICE_KEY;

const { SessionAttachRoute } = await import("./sessions.ws.js");
const { captureUpgradeHeads } = await import("../workspaces/forward-upgrade.js");
const { admitEveryOwner, RequestOwnerAdmission } =
  await import("../../services/service-principals.js");

let sockets: WebSocket[] = [];
let closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  // Clients first: a server closes once every handler has, and a handler lives with its socket.
  await Promise.all(
    sockets.splice(0).map(
      (socket) =>
        new Promise<void>((resolve) => {
          if (socket.readyState === WebSocket.CLOSED) return resolve();
          socket.once("close", () => resolve());
          socket.close();
        }),
    ),
  );
  await Promise.all(closers.map((close) => close()));
  closers = [];
});

const serve = async (served: Served) => {
  let server: Server | undefined;
  const layer = HttpRouter.serve(
    // Served without the authentication gate, so nothing installs an owner admission: admit all.
    SessionAttachRoute.pipe(
      HttpRouter.provideRequest(
        Layer.merge(
          sessionOutputServices(served),
          Layer.succeed(RequestOwnerAdmission, admitEveryOwner),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => (server = captureUpgradeHeads(createServer())), { port: 0 }),
    ),
  );
  const scope = Effect.runSync(Scope.make());
  await Effect.runPromise(Layer.buildWithScope(layer, scope));
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const address = server?.address();
  if (typeof address !== "object" || address === null) throw new Error("expected a TCP address");
  return `ws://127.0.0.1:${address.port}`;
};

/** A text frame as JSON, a binary frame as its text. */
type Frame = { readonly text: unknown } | { readonly binary: string };

const attach = async (
  baseUrl: string,
  query: string,
  headers: Record<string, string> = { authorization: `Bearer ${SERVICE_KEY}` },
) => {
  const socket = new WebSocket(
    `${baseUrl}/v1/sessions/${SESSION_ID}/attach?${query}&ownerUserId=${OWNER}`,
    "sealant.attach.v1",
    { headers },
  );
  sockets.push(socket);
  // Heartbeats say only that the server is there: counted apart, so `frames` is the output.
  const frames: Frame[] = [];
  let heartbeats = 0;
  socket.on("message", (data, isBinary) => {
    const bytes = Buffer.isBuffer(data)
      ? data
      : Array.isArray(data)
        ? Buffer.concat(data)
        : Buffer.from(data);
    if (isBinary) {
      frames.push({ binary: bytes.toString() });
      return;
    }
    const text: unknown = JSON.parse(bytes.toString());
    if (JSON.stringify(text) === '{"t":"heartbeat"}') heartbeats += 1;
    else frames.push({ text });
  });
  const ended = new Promise<{ readonly code: number; readonly reason: string }>((resolve) =>
    socket.on("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
  const closed = ended.then(({ code }) => code);
  await new Promise<void>((resolve, reject) => {
    socket.once("open", () => resolve());
    socket.once("error", reject);
  });
  return { socket, frames, closed, ended, heartbeats: () => heartbeats };
};

/** A memory bus built once for the test, so it can announce a revocation as the database would. */
const memoryBus = async () => {
  const scope = Effect.runSync(Scope.make());
  const context = await Effect.runPromise(
    Layer.buildWithScope(ControlPlaneEventBusLayer.layerMemory, scope),
  );
  closers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
  const control = Context.get(context, ControlPlaneEventBusTest);
  return {
    context,
    announceRevoked: (tokenId: string) =>
      Effect.runPromise(
        control.publish({
          type: "access_token.revoked",
          tokenId,
          ownerUserId: OWNER,
          updatedAt: new Date().toISOString(),
        }),
      ),
    subscribers: () => Effect.runPromise(control.subscribers),
  };
};

/** Marks the token presented as `secret` revoked, as `revokeToken` would. */
const revokeIn = (tokens: TokenStore, secret: string) => {
  const token = tokens.get(secret);
  if (token === undefined) throw new Error(`no token ${secret}`);
  tokens.set(secret, { ...token, revokedAt: new Date() });
  return token.id;
};

const bearer = (secret: string) => ({ authorization: `Bearer ${secret}` });

const eventually = async (condition: () => boolean) => {
  const deadline = Date.now() + 3_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met within 3 s");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

const liveJournal = (records: ReadonlyArray<string>) => {
  const live = Effect.runSync(Queue.unbounded<SealantSessionOutput>());
  return {
    journal: { firstAvailable: 0n, records, live },
    exit: (exitCode: number) =>
      Effect.runSync(Queue.offer(live, { kind: "exited", exitCode }).pipe(Effect.asVoid)),
  };
};

const drive = (socket: WebSocket) => ({
  type: (text: string) => socket.send(Buffer.from(text), { binary: true }),
  control: (frame: object) => socket.send(JSON.stringify(frame)),
});

describe("the session attach socket", () => {
  it("drives a pipe session: output, stdin and signals through, resize refused, then end", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal, exit } = liveJournal(['{"ready":true}\n']);
    const baseUrl = await serve({ session: session({ mode: "pipe" }), journal, calls });
    const { socket, frames, closed } = await attach(baseUrl, "from=0");
    const { type, control } = drive(socket);

    type('{"prompt":"hi"}\n');
    control({ t: "signal", signal: 2 });
    control({ t: "resize", cols: 100, rows: 40 });
    await eventually(() => calls.input.length === 1 && calls.signals.length === 1);
    await eventually(() => frames.some((frame) => "text" in frame && isError(frame.text)));
    exit(0);

    expect(await closed).toBe(1000);
    expect(calls).toEqual({
      input: ['{"prompt":"hi"}\n'],
      resizes: [],
      // SIGINT to the session (not its leader's process), as sealantd's INT (2).
      signals: [["session", DAEMON_SESSION_ID, 2]],
    });
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "1" } },
      { text: { t: "seq", sequence: "0" } },
      { binary: '{"ready":true}\n' },
      { text: { t: "error", message: "A pipe-mode session has no terminal to resize." } },
      { text: { t: "end", status: "exited", exitCode: 0 } },
    ]);
  });

  it("drives a pty session: keystrokes, resize and signals through, then end", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal, exit } = liveJournal(["$ "]);
    const baseUrl = await serve({ session: session({ mode: "pty" }), journal, calls });
    const { socket, frames, closed } = await attach(baseUrl, "from=0");
    const { type, control } = drive(socket);

    type("ls\r");
    control({ t: "resize", cols: 100, rows: 40 });
    control({ t: "signal", signal: 15 });
    await eventually(() => calls.resizes.length === 1 && calls.signals.length === 1);
    exit(143);

    expect(await closed).toBe(1000);
    expect(calls).toEqual({
      input: ["ls\r"],
      resizes: [[100, 40]],
      // POSIX SIGTERM (15) reaches the session as sealantd's TERM (4), which refuses a 15.
      signals: [["session", DAEMON_SESSION_ID, 4]],
    });
    expect(frames.at(-1)).toEqual({ text: { t: "end", status: "exited", exitCode: 143 } });
  });

  it("hands piped input to a slow session whole and in order, one write at a time", async () => {
    const calls: DaemonCalls = daemonCalls();
    const slow = slowInput("2 millis");
    const { journal, exit } = liveJournal([]);
    const baseUrl = await serve({
      session: session({ mode: "pipe" }),
      journal,
      calls,
      slowInput: slow,
    });
    const { socket, frames, closed } = await attach(baseUrl, "from=0");
    const { type } = drive(socket);

    // Past sealantd's 256 requests per connection, sent faster than the session takes them.
    const sent = Array.from({ length: 300 }, (_, index) => `${String(index)}\n`);
    for (const line of sent) type(line);
    await eventually(() => calls.input.join("") === sent.join(""));
    exit(0);

    expect(await closed).toBe(1000);
    expect(slow.most).toBe(1);
    expect(frames.filter((frame) => "text" in frame && isError(frame.text))).toEqual([]);
  });

  it("cuts one input frame past sealantd's frame limit into ordered writes of at most 1 MiB", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal, exit } = liveJournal([]);
    const baseUrl = await serve({ session: session({ mode: "pipe" }), journal, calls });
    const { socket, frames, closed } = await attach(baseUrl, "from=0");

    // 9 MiB in one binary frame, numbered lines so a write reordered or dropped shows.
    const lines = (9 * 1024 * 1024) / 9;
    const sent = Array.from(
      { length: lines },
      (_, index) => `${String(index).padStart(8, "0")}\n`,
    ).join("");
    socket.send(Buffer.from(sent), { binary: true });
    await eventually(
      () => calls.input.reduce((bytes, write) => bytes + write.length, 0) >= sent.length,
    );
    exit(0);

    expect(await closed).toBe(1000);
    expect(calls.input.join("")).toBe(sent);
    expect(Math.max(...calls.input.map((write) => write.length))).toBeLessThanOrEqual(1024 * 1024);
    expect(frames.filter((frame) => "text" in frame && isError(frame.text))).toEqual([]);
  });

  it("sends a signal while input waits on a session that is not reading", async () => {
    const calls: DaemonCalls = daemonCalls();
    const slow = slowInput("1 hour");
    const { journal } = liveJournal([]);
    const baseUrl = await serve({
      session: session({ mode: "pipe" }),
      journal,
      calls,
      slowInput: slow,
    });
    const { socket } = await attach(baseUrl, "from=0");
    const { type, control } = drive(socket);

    type("never read\n");
    await eventually(() => slow.inFlight === 1);
    control({ t: "signal", signal: 2 });

    await eventually(() => calls.signals.length === 1);
    expect(calls.signals).toEqual([["session", DAEMON_SESSION_ID, 2]]);
  });

  it("names records the journal rotated away before the next record's sequence", async () => {
    const live = Effect.runSync(Queue.unbounded<SealantSessionOutput>());
    const baseUrl = await serve({
      session: session(),
      journal: { firstAvailable: 3n, records: ["d"], live },
      record: () => ({ chunks: [], missingEvents: true }),
    });
    const { frames } = await attach(baseUrl, "from=1");
    Effect.runSync(
      Queue.offerAll(live, [
        { kind: "skipped", from: 4n, to: 9n },
        { kind: "output", sequence: 9n, data: new TextEncoder().encode("j") },
      ]),
    );

    await eventually(() => frames.length === 7);
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "4" } },
      { text: { t: "skipped", from: "1", to: "3" } },
      { text: { t: "seq", sequence: "3" } },
      { binary: "d" },
      { text: { t: "skipped", from: "4", to: "9" } },
      { text: { t: "seq", sequence: "9" } },
      { binary: "j" },
    ]);
  });

  it("resumes from the requested journal sequence", async () => {
    const { journal } = liveJournal(["a", "b", "c"]);
    const baseUrl = await serve({ session: session(), journal });
    const { frames } = await attach(baseUrl, "fromSequence=2");

    await eventually(() => frames.length === 3);
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "3" } },
      { text: { t: "seq", sequence: "2" } },
      { binary: "c" },
    ]);
  });

  it("says first where an idle session's journal ends, whatever the run's record counts", async () => {
    const { journal } = liveJournal(["a", "b"]);
    const baseUrl = await serve({
      session: session(),
      journal,
      // The run's record numbers every event of the run: far past the journal's two records.
      record: () => ({
        chunks: [
          { sequence: 40n, text: "a", journal: 0n },
          { sequence: 57n, text: "b", journal: 1n },
        ],
      }),
    });
    const { frames } = await attach(baseUrl, "fromSequence=0");

    await eventually(() => frames.length === 4);
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "2" } },
      { text: { t: "seq", sequence: "0" } },
      { binary: "a" },
      { binary: "b" },
    ]);
  });

  it("says a session that wrote nothing yet has caught up at 0", async () => {
    const { journal } = liveJournal([]);
    const baseUrl = await serve({ session: session(), journal });
    const { frames } = await attach(baseUrl, "fromSequence=0");

    await eventually(() => frames.length === 1);
    expect(frames).toEqual([{ text: { t: "ready", nextSequence: "0" } }]);
  });

  it("names what the record lacks before the journal's first record without waiting for one", async () => {
    // A journal that holds nothing after its rotation, and a record that lost events.
    const baseUrl = await serve({
      session: session(),
      journal: { firstAvailable: 3n, records: [] },
      record: () => ({ chunks: [], missingEvents: true }),
    });
    const { frames } = await attach(baseUrl, "fromSequence=1");

    await eventually(() => frames.length === 2);
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "3" } },
      { text: { t: "skipped", from: "1", to: "3" } },
    ]);
  });

  it("replays a settled session from its record with no ready, then ends", async () => {
    const baseUrl = await serve({
      session: session({ status: "exited", exitCode: 3 }),
      record: () => ({ chunks: [{ sequence: 7n, text: "hi" }] }),
    });
    const { frames, closed } = await attach(baseUrl, "fromSequence=0");

    expect(await closed).toBe(1000);
    expect(frames).toEqual([
      { text: { t: "seq", sequence: "0" } },
      { binary: "hi" },
      { text: { t: "end", status: "exited", exitCode: 3 } },
    ]);
  });

  it("refuses a signal sealantd cannot deliver, and sends nothing", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal } = liveJournal(["$ "]);
    const baseUrl = await serve({ session: session(), journal, calls });
    const { socket, frames } = await attach(baseUrl, "from=0");

    // SIGBUS: a POSIX signal sealantd's wire enum has no value for.
    drive(socket).control({ t: "signal", signal: 7 });
    await eventually(() => frames.some((frame) => "text" in frame && isError(frame.text)));

    expect(frames.find((frame) => "text" in frame && isError(frame.text))).toMatchObject({
      text: { t: "error", message: expect.stringContaining("Signal 7 cannot be sent") },
    });
    expect(calls.signals).toEqual([]);
  });

  it("lets a session:read token watch, and refuses its input and signals", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal } = liveJournal(["$ "]);
    const baseUrl = await serve({ session: session(), journal, calls });
    const { socket, frames } = await attach(baseUrl, "from=0", {
      authorization: `Bearer ${tokenSecret(["session:read"])}`,
    });
    const { type, control } = drive(socket);

    type("rm -rf /\r");
    control({ t: "signal", signal: 9 });
    await eventually(
      () => frames.filter((frame) => "text" in frame && isError(frame.text)).length === 2,
    );

    expect(frames.slice(0, 3)).toEqual([
      { text: { t: "ready", nextSequence: "1" } },
      { text: { t: "seq", sequence: "0" } },
      { binary: "$ " },
    ]);
    expect(calls).toEqual({ input: [], resizes: [], signals: [] });
  });
});

describe("a socket held open on a user access token", () => {
  const A = "slt_token_a";
  const B = "slt_token_b";
  const both = ["session:read", "session:input"] as const;

  it("closes its writer and reader on the token's revocation, and no other socket", async () => {
    const calls: DaemonCalls = daemonCalls();
    const { journal } = liveJournal(["$ "]);
    const bus = await memoryBus();
    const tokens = tokenStore([
      [A, "tok_a", both],
      [B, "tok_b", both],
    ]);
    const baseUrl = await serve({ session: session(), journal, calls, tokens, bus: bus.context });
    const writer = await attach(baseUrl, "from=0", bearer(A));
    const reader = await attach(baseUrl, "from=0", bearer(A));
    const other = await attach(baseUrl, "from=0", bearer(B));
    const service = await attach(baseUrl, "from=0");
    await eventually(() =>
      [writer, reader, other, service].every(({ frames }) => frames.length === 3),
    );
    drive(writer.socket).type("before\r");
    await eventually(() => calls.input.length === 1);

    // One watch for each socket on a token: the service key's has none.
    expect(await bus.subscribers()).toBe(3);
    await bus.announceRevoked(revokeIn(tokens, A));
    const revoked = { code: 1008, reason: "The access token was revoked." };
    expect(await writer.ended).toEqual(revoked);
    expect(await reader.ended).toEqual(revoked);
    // Their watches ended with them.
    let watching = 3;
    await eventually(() => {
      void bus.subscribers().then((count) => (watching = count));
      return watching === 1;
    });

    // The other token's socket and the service key's still drive the session.
    drive(other.socket).type("other\r");
    drive(service.socket).type("service\r");
    await eventually(() => calls.input.length === 3);
    expect(calls.input).toEqual(["before\r", "other\r", "service\r"]);
    expect([other.socket.readyState, service.socket.readyState]).toEqual([
      WebSocket.OPEN,
      WebSocket.OPEN,
    ]);

    // Reattaching with the revoked token is refused at the upgrade.
    await expect(attach(baseUrl, "from=0", bearer(A))).rejects.toThrow(/401/);
  });

  it("closes at the standing recheck when the revocation event was lost", async () => {
    const { journal } = liveJournal(["$ "]);
    const tokens = tokenStore([[A, "tok_a", both]]);
    const baseUrl = await serve({ session: session(), journal, tokens, recheckEvery: "50 millis" });
    const { ended } = await attach(baseUrl, "from=0", bearer(A));

    revokeIn(tokens, A);
    expect(await ended).toEqual({ code: 1008, reason: "The access token was revoked." });
  });

  it("closes when the token expires", async () => {
    const { journal } = liveJournal(["$ "]);
    const tokens = tokenStore([[A, "tok_a", both, new Date(Date.now() + 300)]]);
    const baseUrl = await serve({ session: session(), journal, tokens });
    const { frames, ended } = await attach(baseUrl, "from=0", bearer(A));

    expect(await ended).toEqual({ code: 1008, reason: "The access token has expired." });
    expect(frames).toEqual([
      { text: { t: "ready", nextSequence: "1" } },
      { text: { t: "seq", sequence: "0" } },
      { binary: "$ " },
    ]);
  });
});

const isError = (frame: unknown): boolean =>
  typeof frame === "object" && frame !== null && "t" in frame && frame.t === "error";

describe("the session attach socket's liveness", () => {
  /** A client that answers pings only when `autoPong`, and counts the pings it hears. */
  const client = async (baseUrl: string, autoPong: boolean) => {
    const socket = new WebSocket(
      `${baseUrl}/v1/sessions/${SESSION_ID}/attach?from=0&ownerUserId=${OWNER}`,
      "sealant.attach.v1",
      { headers: { authorization: `Bearer ${SERVICE_KEY}` }, autoPong },
    );
    sockets.push(socket);
    let pings = 0;
    socket.on("ping", () => {
      pings += 1;
    });
    const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return { socket, closed, pings: () => pings };
  };

  it("pings a client, and keeps it while it answers", async () => {
    const { journal } = liveJournal([]);
    const baseUrl = await serve({
      session: session(),
      journal,
      liveness: { pingEvery: "50 millis" },
    });
    const answering = await client(baseUrl, true);

    await eventually(() => answering.pings() >= 5);
    expect(answering.socket.readyState).toBe(WebSocket.OPEN);
  });

  it("sends heartbeats while the session is quiet", async () => {
    const { journal } = liveJournal([]);
    const baseUrl = await serve({
      session: session(),
      journal,
      liveness: { pingEvery: "50 millis" },
    });
    const { heartbeats } = await attach(baseUrl, "from=0");

    await eventually(() => heartbeats() >= 3);
  });

  it("sends a heartbeat as the socket opens, before the first interval", async () => {
    const { journal } = liveJournal([]);
    // The interval far past the test: only a heartbeat sent on opening can arrive.
    const baseUrl = await serve({ session: session(), journal, liveness: { pingEvery: "1 hour" } });
    const { heartbeats } = await attach(baseUrl, "from=0");

    await eventually(() => heartbeats() === 1);
  });

  it("terminates a client that stopped answering its pings", async () => {
    const { journal } = liveJournal([]);
    const baseUrl = await serve({
      session: session(),
      journal,
      liveness: { pingEvery: "50 millis" },
    });
    const silent = await client(baseUrl, false);

    // Terminated, not closed: the client hears no close frame.
    expect(await silent.closed).toBe(1006);
    expect(silent.pings()).toBeGreaterThanOrEqual(1);
  });

  it("reads the journal no faster than a slow client takes its output", async () => {
    // One record at a time: the journal hands out the next only once the route took the last.
    const live = Effect.runSync(Queue.bounded<SealantSessionOutput>(1));
    const RECORDS = 400;
    const record = new Uint8Array(128 * 1024).fill(0x61);
    const baseUrl = await serve({
      session: session(),
      journal: { firstAvailable: 0n, records: [], live },
      liveness: { highWaterBytes: 64 * 1024 },
    });
    const { socket, frames, closed } = await attach(baseUrl, "from=0");
    // The client stops reading: its kernel buffers fill, then the API's.
    socket.pause();
    let offered = 0;
    const producing = Effect.runPromise(
      Effect.forEach(
        Array.from({ length: RECORDS }, (_, index) => index),
        (index) =>
          Queue.offer(live, { kind: "output", sequence: BigInt(index), data: record }).pipe(
            Effect.andThen(
              Effect.sync(() => {
                offered += 1;
              }),
            ),
          ),
        { discard: true },
      ),
    );
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    // 50 MiB were on offer; the route stopped taking them once the client fell behind, with no
    // more than the sockets' kernel buffers and the high-water mark in flight.
    expect(offered).toBeLessThan(RECORDS / 2);

    socket.resume();
    await producing;
    await Effect.runPromise(Queue.offer(live, { kind: "exited", exitCode: 0 }));
    expect(await closed).toBe(1000);
    expect(frames.filter((frame) => "binary" in frame)).toHaveLength(RECORDS);
  });
});
