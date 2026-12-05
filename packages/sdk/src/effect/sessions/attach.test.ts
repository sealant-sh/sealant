/**
 * `Sessions.attach` against a real WebSocket server (`ws`) speaking the attach protocol: output
 * records arrive with their sequence, input and signals go up the same socket, `exit` resolves on
 * the `end` frame alone; a socket cut without `end` is reopened from the record after the last one
 * delivered, with nothing lost or repeated; closing the scope closes the socket. Output skipped
 * just before `end` gets a chunk of its own; a socket that stayed open 30 seconds before it was
 * cut does not count toward the cuts that end the attachment, and cuts in quick succession do,
 * up to the caller's `maxReconnects`. A failed attachment says why in its `reason`. A server that
 * sent heartbeats and then went quiet without a close is attached to again from where the output
 * stopped; one that keeps sending them, or an older one that never sent any, keeps a quiet session.
 * The replay target is the first `ready`, or none once another frame comes first or the
 * attachment ends.
 */
import { describe, expect, it } from "@effect/vitest";
import {
  type Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Redacted,
  Ref,
  Scope,
  Stream,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { WebSocketServer, type RawData, type WebSocket as ServerSocket } from "ws";

import * as SealantConfigLayer from "../config/layer.js";
import { SealantConfig } from "../config/service.js";
import { SessionAttachError, SessionEndedError } from "../errors.js";
import { WebSocketConstructorLayer } from "../websocket.js";
import { MAX_QUEUED_BYTES, MAX_QUEUED_RECORDS } from "./attach.js";
import * as SessionsLayer from "./layer.js";
import { Sessions } from "./service.js";

const KEY = "slt_attach-key";

interface Connection {
  readonly url: URL;
  readonly authorization: string | undefined;
  readonly socket: ServerSocket;
  /** What the client sent: binary frames as text, text frames as they came. */
  readonly received: Queue.Queue<{ readonly binary: boolean; readonly text: string }>;
  /** The close code the server saw. */
  readonly closed: Promise<number>;
}

/** A frame the client sent, as text. */
const rawText = (data: RawData): string =>
  Array.isArray(data)
    ? Buffer.concat(data).toString("utf8")
    : Buffer.from(new Uint8Array(data)).toString("utf8");

/**
 * A WebSocket server on a free port, released with the test's scope. `refuse`: every upgrade is
 * answered 404, as for a session that does not exist.
 */
const serveWith = (options: { readonly refuse?: boolean } = {}) =>
  Effect.gen(function* () {
    const connections = yield* Queue.unbounded<Connection>();
    const upgrades = yield* Queue.unbounded<string>();
    const server = yield* Effect.acquireRelease(
      Effect.callback<WebSocketServer>((resume) => {
        const wss = new WebSocketServer({
          host: "127.0.0.1",
          port: 0,
          verifyClient: (info, callback) => {
            Queue.offerUnsafe(upgrades, info.req.url ?? "/");
            callback(options.refuse !== true, 404);
          },
        });
        wss.on("listening", () => resume(Effect.succeed(wss)));
      }),
      (wss) =>
        Effect.callback<void>((resume) => {
          for (const client of wss.clients) client.terminate();
          wss.close(() => resume(Effect.void));
        }),
    );
    server.on("connection", (socket, request) => {
      const received = Effect.runSync(
        Queue.unbounded<{ readonly binary: boolean; readonly text: string }>(),
      );
      socket.on("message", (data: RawData, binary: boolean) => {
        Queue.offerUnsafe(received, { binary, text: rawText(data) });
      });
      const closed = new Promise<number>((resolve) => socket.on("close", (code) => resolve(code)));
      Queue.offerUnsafe(connections, {
        url: new URL(request.url ?? "/", "http://localhost"),
        authorization: request.headers.authorization,
        socket,
        received,
        closed,
      });
    });
    const address = server.address();
    if (typeof address !== "object" || address === null) return yield* Effect.die("no TCP address");
    const layer = SessionsLayer.layer.pipe(
      Layer.provide([
        SealantConfigLayer.layer({
          baseUrl: `http://127.0.0.1:${String(address.port)}`,
          apiKey: Redacted.make(KEY),
          ownerUserId: "usr_alice",
        }),
        FetchHttpClient.layer,
        WebSocketConstructorLayer,
      ]),
    );
    return { next: Queue.take(connections), upgrades, layer };
  });

const serve = serveWith();

const sendText = (socket: ServerSocket, frame: unknown) => socket.send(JSON.stringify(frame));
const sendRecord = (socket: ServerSocket, data: string) => socket.send(Buffer.from(data));
const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** Lets the socket's frames reach the client, then moves the test clock on. */
const quiet = (duration: Duration.Input) =>
  Effect.andThen(TestClock.withLive(Effect.sleep("20 millis")), TestClock.adjust(duration));

describe("Sessions.attach", () => {
  it.live("streams a pipe session's output, sends stdin and a signal, and resolves on `end`", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      expect(connection.url.pathname).toBe("/v1/sessions/ses_1/attach");
      expect(connection.url.searchParams.get("fromSequence")).toBe("0");
      expect(connection.url.searchParams.get("ownerUserId")).toBe("usr_alice");
      expect(connection.url.href).not.toContain(KEY);
      expect(connection.authorization).toBe(`Bearer ${KEY}`);

      sendText(connection.socket, { t: "seq", sequence: "0" });
      sendRecord(connection.socket, "ready\n");
      sendRecord(connection.socket, "> ");
      const first = yield* attached.output.pipe(Stream.take(2), Stream.runCollect);
      expect(first.map((c) => [c.sequence, text(c.data)])).toEqual([
        [0n, "ready\n"],
        [1n, "> "],
      ]);

      yield* attached.write("ping\n");
      yield* attached.signal(2);
      expect(yield* Queue.take(connection.received)).toEqual({ binary: true, text: "ping\n" });
      expect(yield* Queue.take(connection.received)).toEqual({
        binary: false,
        text: JSON.stringify({ t: "signal", signal: 2 }),
      });

      sendText(connection.socket, { t: "end", status: "exited", exitCode: 0 });
      connection.socket.close(1000);
      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      // The output ends with the session, and input after it fails at once.
      expect(yield* attached.output.pipe(Stream.runCollect)).toEqual([]);
      const late = yield* attached.write("too late").pipe(Effect.flip);
      expect(late).toBeInstanceOf(SessionEndedError);
    }),
  );

  it.live(
    "reopens a socket cut without `end` from the next record, losing and repeating none",
    () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        const attached = yield* sessions.attach("ses_1", { fromSequence: 5n });
        const first = yield* server.next;
        expect(first.url.searchParams.get("fromSequence")).toBe("5");
        sendText(first.socket, { t: "seq", sequence: "5" });
        sendRecord(first.socket, "a");
        sendRecord(first.socket, "b");
        const before = yield* attached.output.pipe(Stream.take(2), Stream.runCollect);

        // An API restart: the socket closes 1011, with no `end`.
        first.socket.close(1011);
        yield* Effect.promise(() => first.closed);
        // Sent while the socket is reopening: it waits, and goes up the new one.
        const write = yield* attached.write("typed during the cut").pipe(Effect.forkChild);

        const second = yield* server.next;
        expect(second.url.searchParams.get("fromSequence")).toBe("7");
        // The server replays from one record earlier than asked: the client drops the repeat.
        sendText(second.socket, { t: "seq", sequence: "6" });
        sendRecord(second.socket, "b");
        sendRecord(second.socket, "c");
        sendText(second.socket, { t: "end", status: "exited", exitCode: 3 });
        second.socket.close(1000);

        const after = yield* attached.output.pipe(Stream.runCollect);
        const all = [...before, ...after];
        expect(all.map((c) => [c.sequence, text(c.data)])).toEqual([
          [5n, "a"],
          [6n, "b"],
          [7n, "c"],
        ]);
        expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 3 });
        yield* Fiber.join(write);
        expect(yield* Queue.take(second.received)).toEqual({
          binary: true,
          text: "typed during the cut",
        });
      }),
  );

  it.live("closes the socket when its scope closes", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const scope = yield* Scope.make();
      yield* sessions.attach("ses_1").pipe(Scope.provide(scope));
      const connection = yield* server.next;
      yield* Scope.close(scope, Exit.void);
      expect(yield* Effect.promise(() => connection.closed)).toBe(1000);
    }),
  );

  it.live("marks the record after output the journal no longer held with where the gap began", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1", { fromSequence: 2n });
      const connection = yield* server.next;
      sendText(connection.socket, { t: "skipped", from: "2", to: "5" });
      sendText(connection.socket, { t: "seq", sequence: "5" });
      sendRecord(connection.socket, "f");
      sendRecord(connection.socket, "g");
      const chunks = yield* attached.output.pipe(Stream.take(2), Stream.runCollect);
      expect(chunks.map((c) => [c.sequence, text(c.data), c.skippedFrom])).toEqual([
        [5n, "f", 2n],
        [6n, "g", undefined],
      ]);
    }),
  );

  it.live("names output skipped just before `end` with a last chunk that has no bytes", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      sendText(connection.socket, { t: "seq", sequence: "0" });
      sendRecord(connection.socket, "a");
      // The run's output budget withheld records 1 to 3, then the session exited.
      sendText(connection.socket, { t: "skipped", from: "1", to: "4" });
      sendText(connection.socket, { t: "end", status: "exited", exitCode: 0 });
      connection.socket.close(1000);

      const chunks = yield* attached.output.pipe(Stream.runCollect);
      expect(chunks.map((c) => [c.sequence, text(c.data), c.skippedFrom])).toEqual([
        [0n, "a", undefined],
        [4n, "", 1n],
      ]);
      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
    }),
  );

  it.effect("keeps reopening a socket a proxy cuts every time it has been idle a while", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      // More cuts than the attachment allows in a row, each after 40 quiet seconds.
      for (let cut = 0; cut < 12; cut += 1) {
        const connection = yield* server.next;
        yield* TestClock.adjust("40 seconds");
        connection.socket.close(1011);
        yield* Effect.promise(() => connection.closed);
        yield* TestClock.withLive(Effect.sleep("20 millis"));
        yield* TestClock.adjust("1 second");
      }
      const last = yield* server.next;
      sendText(last.socket, { t: "end", status: "exited", exitCode: 0 });
      last.socket.close(1000);

      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
    }).pipe(Effect.scoped),
  );

  it.effect("gives up after eight cuts in a row that each came at once", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const exit = yield* Effect.forkChild(Effect.flip(attached.exit));
      for (let cut = 0; cut <= 8; cut += 1) {
        const connection = yield* server.next;
        connection.socket.close(1011);
        yield* Effect.promise(() => connection.closed);
        yield* TestClock.withLive(Effect.sleep("20 millis"));
        yield* TestClock.adjust("6 seconds");
      }

      const error = yield* Fiber.join(exit);
      expect(error).toBeInstanceOf(SessionAttachError);
      expect(error.reason).toBe("disconnected");
      expect(error.message).toBe(
        "The attach socket for session ses_1 was cut 8 times in a row without output.",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("with no limit on reconnects, rides out a long outage and resumes where it was", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1", { maxReconnects: Infinity });
      const first = yield* server.next;
      sendText(first.socket, { t: "seq", sequence: "0" });
      sendRecord(first.socket, "a");
      const record = yield* Stream.runHead(attached.output);
      // Twenty cuts in a row with no output, each at once: a control plane down for minutes.
      for (let cut = 0; cut < 20; cut += 1) {
        const connection = cut === 0 ? first : yield* server.next;
        connection.socket.close(1011);
        yield* Effect.promise(() => connection.closed);
        yield* TestClock.withLive(Effect.sleep("20 millis"));
        yield* TestClock.adjust("6 seconds");
      }
      const back = yield* server.next;
      sendText(back.socket, { t: "end", status: "exited", exitCode: 0 });
      back.socket.close(1000);

      expect(Option.map(record, (chunk) => text(chunk.data))).toEqual(Option.some("a"));
      expect(back.url.searchParams.get("fromSequence")).toBe("1");
      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
    }).pipe(Effect.scoped),
  );

  describe("heartbeats", () => {
    it.effect("attach again once a server that sent them goes quiet without a close", () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        const attached = yield* sessions.attach("ses_1");
        const vanished = yield* server.next;
        sendText(vanished.socket, { t: "heartbeat" });
        sendText(vanished.socket, { t: "seq", sequence: "0" });
        sendRecord(vanished.socket, "a");
        const record = yield* Stream.runHead(attached.output);
        // The host is gone: no frame, no close, the TCP connection still up.
        yield* quiet("91 seconds");
        yield* quiet("1 second");

        const back = yield* server.next;
        expect(back.url.searchParams.get("fromSequence")).toBe("1");
        expect(Option.map(record, (chunk) => text(chunk.data))).toEqual(Option.some("a"));
        sendText(back.socket, { t: "end", status: "exited", exitCode: 0 });
        back.socket.close(1000);
        expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      }).pipe(Effect.scoped),
    );

    it.effect("keep a quiet session attached for as long as they come", () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        yield* sessions.attach("ses_1");
        const connection = yield* server.next;
        for (let beat = 0; beat < 20; beat += 1) {
          sendText(connection.socket, { t: "heartbeat" });
          yield* quiet("30 seconds");
        }

        expect(yield* Queue.size(server.upgrades)).toBe(1);
        expect(connection.socket.readyState).toBe(connection.socket.OPEN);
      }).pipe(Effect.scoped),
    );

    it.effect("never cut a quiet session on a server that sends none", () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        yield* sessions.attach("ses_1");
        const connection = yield* server.next;
        for (let minute = 0; minute < 10; minute += 1) yield* quiet("1 minute");

        expect(yield* Queue.size(server.upgrades)).toBe(1);
        expect(connection.socket.readyState).toBe(connection.socket.OPEN);
      }).pipe(Effect.scoped),
    );
  });

  it.live("gives up at once when the socket is closed for a revoked or expired credential", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      connection.socket.close(1008, "The access token was revoked.");

      const error = yield* attached.exit.pipe(Effect.flip);
      expect(error).toBeInstanceOf(SessionAttachError);
      expect(error.reason).toBe("revoked");
      expect(error.closeCode).toBe(1008);
      expect(error.message).toContain("The access token was revoked.");
      // Not reopened: a reconnect would be refused every time.
      yield* Effect.sleep("300 millis");
      expect(yield* Queue.size(server.upgrades)).toBe(1);
    }),
  );

  it.live("fails the attachment, never leaving it hanging, when reading a frame breaks", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      // Past the wire schema, but no sequence: reading it breaks the read loop.
      sendText(connection.socket, { t: "seq", sequence: "not-a-sequence" });

      const error = yield* attached.exit.pipe(Effect.timeout("2 seconds"), Effect.flip);
      expect(error).toBeInstanceOf(SessionAttachError);
      const outputError = yield* attached.output.pipe(Stream.runDrain, Effect.flip);
      expect(outputError).toBeInstanceOf(SessionAttachError);
    }),
  );

  it.live("fails the output of a reader that fell too far behind, and still resolves exit", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      sendText(connection.socket, { t: "seq", sequence: "0" });
      for (let index = 0; index <= MAX_QUEUED_RECORDS; index++) sendRecord(connection.socket, "x");
      sendText(connection.socket, { t: "end", status: "exited", exitCode: 0 });
      connection.socket.close(1000);

      // Nobody read the output, and the end still arrives.
      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      const read = yield* Ref.make(0);
      const error = yield* attached.output.pipe(
        Stream.runForEach(() => Ref.update(read, (n) => n + 1)),
        Effect.flip,
      );
      expect(error).toBeInstanceOf(SessionAttachError);
      expect(error.reason).toBe("overflow");
      expect(yield* Ref.get(read)).toBe(MAX_QUEUED_RECORDS);
    }),
  );

  it.live("fails the output, rather than drop it, when the gap before `end` finds it full", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      sendText(connection.socket, { t: "seq", sequence: "0" });
      for (let index = 0; index < MAX_QUEUED_RECORDS; index++) sendRecord(connection.socket, "x");
      const last = String(MAX_QUEUED_RECORDS);
      sendText(connection.socket, { t: "skipped", from: last, to: String(MAX_QUEUED_RECORDS + 3) });
      sendText(connection.socket, { t: "end", status: "exited", exitCode: 0 });
      connection.socket.close(1000);

      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      const read = yield* Ref.make(0);
      const error = yield* attached.output.pipe(
        Stream.runForEach(() => Ref.update(read, (n) => n + 1)),
        Effect.flip,
      );
      // Every record fit; the chunk saying the last three are gone did not, and is not lost.
      expect(yield* Ref.get(read)).toBe(MAX_QUEUED_RECORDS);
      expect(error.reason).toBe("overflow");
      expect(error.message).toContain(`from sequence ${last}`);
    }),
  );

  it.live("fails the output of a reader that fell more bytes behind than it holds", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const connection = yield* server.next;
      // 64 KiB pipe reads, far fewer than the records it holds, but more bytes.
      const read = "x".repeat(64 * 1024);
      const fit = MAX_QUEUED_BYTES / read.length;
      sendText(connection.socket, { t: "seq", sequence: "0" });
      for (let index = 0; index <= fit; index++) sendRecord(connection.socket, read);
      sendText(connection.socket, { t: "end", status: "exited", exitCode: 0 });
      connection.socket.close(1000);

      expect(yield* attached.exit).toEqual({ status: "exited", exitCode: 0 });
      const taken = yield* Ref.make(0);
      const error = yield* attached.output.pipe(
        Stream.runForEach(() => Ref.update(taken, (n) => n + 1)),
        Effect.flip,
      );
      expect(error.reason).toBe("overflow");
      expect(yield* Ref.get(taken)).toBe(fit);
    }),
  );

  it.live(
    "takes the replay target from the first `ready`, and a reconnect's does not move it",
    () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        const attached = yield* sessions.attach("ses_1");
        const first = yield* server.next;
        // A refused resize says nothing about the replay.
        sendText(first.socket, { t: "error", message: "A pipe-mode session has no terminal." });
        sendText(first.socket, { t: "ready", nextSequence: "2" });
        sendText(first.socket, { t: "seq", sequence: "0" });
        sendRecord(first.socket, "a");
        expect(yield* attached.replayTarget).toEqual(Option.some(2n));
        yield* attached.output.pipe(Stream.take(1), Stream.runDrain);

        first.socket.close(1011);
        const second = yield* server.next;
        sendText(second.socket, { t: "ready", nextSequence: "9" });
        sendText(second.socket, { t: "seq", sequence: "1" });
        sendRecord(second.socket, "b");
        yield* attached.output.pipe(Stream.take(1), Stream.runDrain);
        expect(yield* attached.replayTarget).toEqual(Option.some(2n));
      }),
  );

  it.live(
    "has no replay target when a control plane that predates `ready` sends a record first",
    () =>
      Effect.gen(function* () {
        const server = yield* serve;
        const sessions = yield* Effect.provide(Sessions, server.layer);
        const attached = yield* sessions.attach("ses_1");
        const connection = yield* server.next;
        sendText(connection.socket, { t: "seq", sequence: "0" });
        sendRecord(connection.socket, "a");
        expect(yield* attached.replayTarget).toEqual(Option.none());
        // A `ready` after output is too late to be the replay's.
        sendText(connection.socket, { t: "ready", nextSequence: "5" });
        sendRecord(connection.socket, "b");
        yield* attached.output.pipe(Stream.take(2), Stream.runDrain);
        expect(yield* attached.replayTarget).toEqual(Option.none());
      }),
  );

  it.live("waits for the reconnect's `ready` when the first socket is cut before any frame", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const attached = yield* sessions.attach("ses_1");
      const first = yield* server.next;
      first.socket.close(1011);
      const second = yield* server.next;
      sendText(second.socket, { t: "ready", nextSequence: "0" });
      expect(yield* attached.replayTarget).toEqual(Option.some(0n));
    }),
  );

  it.live("has no replay target once the attachment ends before any frame", () =>
    Effect.gen(function* () {
      const server = yield* serve;
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const scope = yield* Scope.make();
      const attached = yield* sessions.attach("ses_1").pipe(Scope.provide(scope));
      yield* server.next;
      const target = yield* Effect.forkChild(attached.replayTarget);
      yield* Scope.close(scope, Exit.void);
      expect(yield* Fiber.join(target)).toEqual(Option.none());
    }),
  );

  it.live("fails to attach when the upgrade is refused, without trying again", () =>
    Effect.gen(function* () {
      const server = yield* serveWith({ refuse: true });
      const sessions = yield* Effect.provide(Sessions, server.layer);
      const error = yield* sessions.attach("ses_gone").pipe(Effect.flip);
      expect(error).toBeInstanceOf(SessionAttachError);
      expect(error.reason).toBe("initial-connect");
      yield* Effect.sleep("300 millis");
      expect(yield* Queue.size(server.upgrades)).toBe(1);
    }),
  );
});
