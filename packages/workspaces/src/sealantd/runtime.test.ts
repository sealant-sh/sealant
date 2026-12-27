/**
 * Unit test for the P5 `SealantRuntime` Effect service. Docker-free and fast: instead of the
 * docker-exec bridge, it provides a `LocalSocketTransport` test layer that spawns the REAL local
 * sealantd binary on a temp Unix socket and yields a `net.Socket` (a `Duplex`) connected to it. This
 * still exercises the full service stack — `SealantTransport` -> `SealantRuntime.connect` ->
 * `SealantClient.fromStream` over genuine length-prefixed protobuf frames — proving the Effect
 * wrapper drives the same request/response/event machinery as the production docker path, without
 * mocking the wire protocol.
 *
 * The daemon runs natively here, and we connect as the same uid that launched it, so the daemon's
 * `SO_PEERCRED` check admits us. Without a binary the suite skips; `pnpm verify db sealantd-runtime`
 * (which CI's Tests job runs) supplies the pinned one and refuses the skip.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { StreamKind, RuntimeState } from "@sealant/runtime-client";
import {
  asEvent,
  asResponse,
  CaptureClass,
  CaptureClassSnapsSchema,
  CaptureOverdueSchema,
  CaptureReplannedSchema,
  CaptureRepositoryOutcome,
  CaptureRootStatusSchema,
  CaptureStatusReportSchema,
  create,
  type EventEnvelope,
  FrameDecoder,
} from "@sealant/runtime-protocol";
import { Cause, Effect, Exit, Layer, Option, Schema, Stream } from "effect";

import { FIXED_SYSTEM_PATH } from "../buildkit/person-layout.js";
import { liveDotfilesStageChannel } from "../runtime/dotfiles-apply.js";
import { runHomeScriptInSession } from "../runtime/home-credentials.js";
import { writeControlCredentialFiles } from "../runtime/kubernetes/adapter.js";
import { liveProcessUserChannel, processUserCheckOutcome } from "../runtime/process-user.js";
import { attachedExitEnded } from "./attached-exit.js";
import * as SealantRuntimeLayer from "./runtime/layer.js";
import {
  captureFlushReportFromWire,
  snapFailureSummary,
  captureReplanReportFromWire,
  SealantControlError,
  SealantRuntime,
  SealantTransport,
  TransportError,
  type SealantSessionOutput,
  type SealantTransportService,
} from "./runtime/service.js";
import { DaemonSessionId, DaemonSignals, daemonSignalFromPosix } from "./signals.js";

/**
 * The sealantd to drive: `SEALANTD_BIN` when set (`pnpm verify db` and CI pass the pinned one from
 * the staged Boat bundle), else the dev-host debug binary of a sibling `sealantd` checkout.
 */
const SEALANTD_BIN =
  process.env.SEALANTD_BIN ??
  fileURLToPath(new URL("../../../../../sealantd/target/debug/sealantd", import.meta.url));

const hasBinary = existsSync(SEALANTD_BIN);

const versionIn = (text: string): { major: number; minor: number } | null => {
  const version = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return version === null ? null : { major: Number(version[1]), minor: Number(version[2]) };
};

/**
 * The local daemon's version, or null when there is no binary or it is unknown. Capture commands
 * are versioned: an older daemon never answers an unknown command, so each round-trip test below
 * only runs against a binary known to be at least the version that added it. Every sealantd build
 * reports `0.0.0` (SLNT-981), so the pinned release is known by its bytes, as the Boat bundle pins
 * it, and takes the version of its pinned tag.
 */
const daemonVersion = (() => {
  if (!hasBinary) {
    return null;
  }
  const pin = Schema.decodeUnknownSync(
    Schema.Struct({ source: Schema.String, sealantd: Schema.String }),
  )(JSON.parse(readFileSync(new URL("../images/boat/runtime-pin.json", import.meta.url), "utf8")));
  if (createHash("sha256").update(readFileSync(SEALANTD_BIN)).digest("hex") === pin.sealantd) {
    // `ghcr.io/…/sealantd-next:0.21.0-next.235@sha256:…`: the first x.y.z is the tag's.
    return versionIn(pin.source);
  }
  const printed = spawnSync(SEALANTD_BIN, ["--print-capabilities"], {
    encoding: "utf8",
  });
  const reported = /"daemonVersion":\s*"([^"]*)"/.exec(printed.stdout)?.[1];
  return reported === undefined || reported === "0.0.0" ? null : versionIn(reported);
})();
const daemonAtLeast = (major: number, minor: number): boolean =>
  daemonVersion !== null &&
  (daemonVersion.major > major || (daemonVersion.major === major && daemonVersion.minor >= minor));
/** `capture.flush` exists from sealantd 0.14 (ADR-0015). */
const daemonSupportsCapture = daemonAtLeast(0, 14);
/** `capture.replan` exists from sealantd 0.15. */
const daemonSupportsReplan = daemonAtLeast(0, 15);

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** A plain credential file injection (no home) of `content`. */
const file = (path: string, content: string, mode = "600") => ({
  path,
  contentBase64: Buffer.from(content, "utf8").toString("base64"),
  mode,
});

/** Tracks spawned daemons + temp dirs so the suite can tear them down between cases. */
const spawned: Array<{ child: ChildProcess; dir: string }> = [];

afterEach(() => {
  for (const { child, dir } of spawned.splice(0)) {
    child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
});

/**
 * Test transport: spawns a real local sealantd on a temp Unix socket and connects a `net.Socket`.
 * The acquire/release shape mirrors `DockerExecTransport` — the Scope finalizer destroys the socket
 * and SIGKILLs the daemon — so the service exercises the identical resource-safety contract.
 */
const localSocketTransport: SealantTransportService = {
  open: () =>
    Effect.acquireRelease(
      Effect.tryPromise({
        try: async () => {
          const dir = mkdtempSync(`${tmpdir()}/sealantd-unit-`);
          const socketPath = `${dir}/control.sock`;
          const child = spawn(
            SEALANTD_BIN,
            ["--socket", socketPath, "--workspace", dir, "--log-level", "warn"],
            { stdio: ["ignore", "pipe", "pipe"] },
          );
          spawned.push({ child, dir });

          for (let attempt = 0; attempt < 200 && !existsSync(socketPath); attempt++) {
            await delay(25);
          }
          if (!existsSync(socketPath)) {
            throw new Error("sealantd never created its control socket");
          }

          const socket = connect(socketPath);
          await new Promise<void>((resolve, reject) => {
            socket.once("connect", () => resolve());
            socket.once("error", reject);
          });

          return { socket, child, dir };
        },
        catch: (cause) =>
          new TransportError({
            operation: "open",
            message: cause instanceof Error ? cause.message : "local sealant transport failed",
            cause,
          }),
      }),
      ({ socket, child, dir }) =>
        Effect.sync(() => {
          socket.destroy();
          child.kill("SIGKILL");
          rmSync(dir, { recursive: true, force: true });
        }),
    ).pipe(Effect.map(({ socket }) => socket)),
};

const LocalSocketTransportLive = Layer.succeed(SealantTransport, localSocketTransport);

/** The runtime service wired to the local-socket test transport. */
const TestLayer = SealantRuntimeLayer.layerNoDeps.pipe(Layer.provide(LocalSocketTransportLive));

/** A local sealantd that several connections can reach, torn down with the test. */
const spawnDaemon = async (): Promise<string> => {
  const dir = mkdtempSync(`${tmpdir()}/sealantd-unit-`);
  const socketPath = `${dir}/control.sock`;
  const child = spawn(
    SEALANTD_BIN,
    ["--socket", socketPath, "--workspace", dir, "--log-level", "warn"],
    {
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  spawned.push({ child, dir });
  for (let attempt = 0; attempt < 200 && !existsSync(socketPath); attempt++) await delay(25);
  if (!existsSync(socketPath)) throw new Error("sealantd never created its control socket");
  return socketPath;
};

const until = async (condition: () => boolean, ms = 3_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(10);
  }
};

const TARGET = {
  kind: "docker-exec" as const,
  containerId: "unused",
  socketPath: "unused",
};

/** A followed journal as text: each record with its sequence, each gap, the exit. */
const shown = (items: Iterable<SealantSessionOutput>) =>
  Array.from(items, (item) =>
    item.kind === "output"
      ? `${item.sequence}:${Buffer.from(item.data).toString()}`
      : item.kind === "skipped"
        ? `skipped ${item.from}..${item.to}`
        : `exited ${String(item.exitCode)}`,
  );

describe.skipIf(!hasBinary)("SealantRuntime service (local sealantd, docker-free)", () => {
  it.live("connect -> health round-trips a HEALTHY control channel", () =>
    Effect.gen(function* () {
      const health = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET);
          return yield* session.health;
        }),
      ).pipe(Effect.provide(TestLayer));

      expect(health.state).toBe(RuntimeState.HEALTHY);
      expect(health.runtimeId).toMatch(/^rt_/);
    }),
  );

  it.live("openForward bridges bytes to a TCP listener and drains the tail on half-close", () =>
    Effect.gen(function* () {
      // Echo server on an ephemeral port. The daemon runs locally in this
      // suite, so its 127.0.0.1 is ours.
      const server = createServer((socket) => {
        socket.on("data", (data) => socket.write(data));
        socket.on("end", () => socket.end());
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
      );
      const address = server.address();
      if (address === null || typeof address === "string")
        throw new Error("the server is not on TCP");
      const port = address.port;

      yield* Effect.gen(function* () {
        const echoed = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);
            const forward = yield* session.openForward(port);
            return yield* Effect.promise(async () => {
              forward.channel.write(new TextEncoder().encode("ping"));
              // Half-close outbound; the echo's response must still drain.
              forward.channel.end();
              const chunks: Uint8Array[] = [];
              for await (const chunk of forward.channel) {
                chunks.push(chunk);
              }
              return Buffer.concat(chunks).toString();
            });
          }),
        ).pipe(Effect.provide(TestLayer));
        expect(echoed).toBe("ping");

        // The named-host form resolves inside the daemon's own namespace too.
        const echoedNamed = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);
            const forward = yield* session.openForward(port, "localhost");
            return yield* Effect.promise(async () => {
              forward.channel.write(new TextEncoder().encode("named"));
              forward.channel.end();
              const chunks: Uint8Array[] = [];
              for await (const chunk of forward.channel) {
                chunks.push(chunk);
              }
              return Buffer.concat(chunks).toString();
            });
          }),
        ).pipe(Effect.provide(TestLayer));
        expect(echoedNamed).toBe("named");
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            server.close();
          }),
        ),
      );
    }),
  );

  it.live("openForward to a port nobody listens on fails on the typed channel", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);
            // Port 1 on loopback: reserved, never listening in this suite.
            return yield* session.openForward(1);
          }),
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
        expect(error).toBeInstanceOf(SealantControlError);
        if (!(error instanceof SealantControlError))
          throw new Error("expected a SealantControlError");
        expect(error.operation).toBe("openForward");
      }
    }),
  );

  it.live(
    "connect -> exec -> events Stream yields processStarted + STDOUT + processExited(0)",
    () =>
      Effect.gen(function* () {
        const result = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);

            const accepted = yield* session.exec({
              executable: "/bin/sh",
              args: ["-c", "echo hi"],
              stdin: false,
            });

            // Drain the telemetry Stream until this process exits, collecting the triad we assert on.
            const events = yield* session.events.pipe(
              Stream.filter(
                (event: EventEnvelope) =>
                  event.processId === undefined || event.processId === accepted.processId,
              ),
              Stream.takeUntil((event: EventEnvelope) => event.payload.case === "processExited"),
              Stream.runCollect,
            );

            return { accepted, events };
          }),
        ).pipe(Effect.provide(TestLayer));

        expect(result.accepted.processId).toMatch(/^proc_/);

        let sawProcessStarted = false;
        let stdout = "";
        let exitCode: number | undefined;
        for (const event of result.events) {
          const payload = event.payload;
          if (payload.case === "processStarted") {
            sawProcessStarted = true;
          } else if (
            payload.case === "ioChunk" &&
            payload.value.stream === StreamKind.STDOUT &&
            payload.value.content !== undefined
          ) {
            stdout += Buffer.from(payload.value.content).toString("utf8");
          } else if (payload.case === "processExited") {
            exitCode = payload.value.exitCode;
          }
        }

        expect(sawProcessStarted).toBe(true);
        expect(stdout).toBe("hi\n");
        expect(exitCode).toBe(0);
      }),
  );

  it.live("maps the SDK's SealantError onto the typed SealantControlError channel", () =>
    Effect.gen(function* () {
      // A non-existent executable makes the daemon return a typed control error; the service must
      // surface it as a tagged `SealantControlError` (with the daemon's numeric code), not a throw.
      const exit = yield* Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);
            return yield* session.exec({
              executable: "/definitely/not/here",
              args: [],
              stdin: false,
            });
          }),
        ).pipe(Effect.provide(TestLayer)),
      );

      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
        expect(error).toBeInstanceOf(SealantControlError);
        if (!(error instanceof SealantControlError))
          throw new Error("expected a SealantControlError");
        expect(error.operation).toBe("exec");
        expect(typeof error.code).toBe("number");
      }
    }),
  );

  it.live.skipIf(!daemonSupportsCapture)(
    "captureFlush on a daemon without a capture store fails on the typed channel",
    () =>
      Effect.gen(function* () {
        // `capture.flush` (sealantd 0.14, ADR-0015) only answers on a capture-sourced boot; a bare
        // daemon refuses it with a typed control error naming the missing store.
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const runtime = yield* SealantRuntime;
              const session = yield* runtime.connect(TARGET);
              return yield* session.captureFlush();
            }),
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          expect(error).toBeInstanceOf(SealantControlError);
          if (!(error instanceof SealantControlError))
            throw new Error("expected a SealantControlError");
          expect(error.operation).toBe("captureFlush");
          expect(error.message).toMatch(/capture/i);
        }
      }),
  );

  it.live.skipIf(!daemonSupportsReplan)(
    "captureReplan on a daemon without a capture store fails on the typed channel",
    () =>
      Effect.gen(function* () {
        // `capture.replan` (sealantd 0.15) re-fetches the plan over the session channel, which a
        // bare daemon never opened; it refuses with a typed control error naming the missing store.
        const exit = yield* Effect.exit(
          Effect.scoped(
            Effect.gen(function* () {
              const runtime = yield* SealantRuntime;
              const session = yield* runtime.connect(TARGET);
              return yield* session.captureReplan();
            }),
          ).pipe(Effect.provide(TestLayer)),
        );

        expect(Exit.isFailure(exit)).toBe(true);
        if (Exit.isFailure(exit)) {
          const error = Option.getOrUndefined(Cause.findErrorOption(exit.cause));
          expect(error).toBeInstanceOf(SealantControlError);
          if (!(error instanceof SealantControlError))
            throw new Error("expected a SealantControlError");
          expect(error.operation).toBe("captureReplan");
          expect(error.message).toMatch(/capture/i);
        }
      }),
  );

  it.live(
    "follows a session's journal with the sequences sealantd stamped, from any cursor, to its exit",
    () =>
      Effect.gen(function* () {
        const followed = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const session = yield* runtime.connect(TARGET);
            const opened = yield* session.openSession({
              shell: "/bin/sh",
              args: ["-c", "printf one; sleep 0.2; printf two; sleep 0.2; printf three; exit 3"],
              mode: "pipe",
              cols: 80,
              rows: 24,
            });
            const all = yield* Stream.runCollect(session.followSessionOutput(opened.sessionId, 0n));
            const fromSecond = yield* Stream.runCollect(
              session.followSessionOutput(opened.sessionId, 1n),
            );
            return { all, fromSecond };
          }),
        ).pipe(Effect.provide(TestLayer));

        expect(shown(followed.all)).toEqual(["0:one", "1:two", "2:three", "exited 3"]);
        // Replay from a later cursor keeps the journal's own numbering, and nothing was rotated away.
        expect(shown(followed.fromSecond)).toEqual(["1:two", "2:three", "exited 3"]);
      }),
  );

  it.live("names a session's journal tail as its window's next sequence, not a page's end", () =>
    Effect.gen(function* () {
      const window = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET);
          const opened = yield* session.openSession({
            shell: "/bin/sh",
            args: ["-c", "printf one; sleep 0.2; printf two; sleep 0.2; printf three; exit 3"],
            mode: "pipe",
            cols: 80,
            rows: 24,
          });
          // Read to the session's end, so its journal holds every record.
          yield* Stream.runDrain(session.followSessionOutput(opened.sessionId, 0n));
          return yield* session.sessionOutputWindow(opened.sessionId);
        }),
      ).pipe(Effect.provide(TestLayer));

      // Three records, 0 to 2: the next one the journal takes is 3, wherever a reader stands.
      expect(window).toEqual({
        firstAvailableSequence: 0n,
        nextSequence: 3n,
        exit: { exitCode: 3 },
      });
    }),
  );

  it.live("delivers SIGTERM to a session through its session id, and the session ends by it", () =>
    Effect.gen(function* () {
      const ended = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET);
          const opened = yield* session.openSession({
            shell: "/bin/sh",
            args: ["-c", "printf ready; exec sleep 30"],
            mode: "pipe",
            cols: 80,
            rows: 24,
          });
          const output = session.followSessionOutput(opened.sessionId, 0n);
          // Signal once the program runs, then read to the session's end.
          yield* output.pipe(Stream.take(1), Stream.runDrain);
          yield* session.signalSession(
            DaemonSessionId(opened.sessionId),
            daemonSignalFromPosix(15) ?? DaemonSignals.KILL,
          );
          return yield* Stream.runCollect(output);
        }),
      ).pipe(Effect.provide(TestLayer));

      // The leader died of SIGTERM (POSIX 15): no exit code.
      expect(Array.from(ended).at(-1)).toEqual({ kind: "exited", signal: 15 });
    }),
  );

  it.live(
    "answers each home script's own exit on one connection, one that exits before the caller waits included",
    () =>
      Effect.gen(function* () {
        // A launch writes its credential files one after another over one connection (SLNT-1673):
        // the second write's wait read events the first wait had ended, and reported no exit.
        const exits = yield* Effect.scoped(
          Effect.gen(function* () {
            const runtime = yield* SealantRuntime;
            const connected = yield* runtime.connect(TARGET);
            // The wait for each exit starts well after the script has read its stdin and exited.
            const session = {
              ...connected,
              closeStdin: (processId: string) =>
                connected.closeStdin(processId).pipe(Effect.andThen(Effect.sleep("200 millis"))),
            };
            const first = yield* runHomeScriptInSession(session, "cat >/dev/null; exit 7", "a");
            const second = yield* runHomeScriptInSession(session, "cat >/dev/null; exit 5", "b");
            return [first.exitCode, second.exitCode];
          }),
        ).pipe(Effect.provide(TestLayer));

        expect(exits).toEqual([7, 5]);
      }),
  );

  it.live("answers a home script's exit on a connection whose events never arrive", () =>
    Effect.gen(function* () {
      // A lagging connection loses events, a process's exit among them (SLNT-1675); a muted one
      // gets none at all. The script's exit comes over its own channel, so it is still answered.
      const run = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET, { muteEvents: true });
          return yield* runHomeScriptInSession(
            session,
            "cat >/dev/null; echo done >&2; exit 7",
            "a",
          );
        }),
      ).pipe(Effect.provide(TestLayer));

      expect(run).toEqual({ exitCode: 7, signal: undefined, output: "done\n" });
    }),
  );

  describe("dotfiles staging and the process-user check, on connections that read no events", () => {
    // A lagging connection loses events, a process's exit among them; these channels' connections
    // are muted, so they get none at all. Each answer is its command's own channel's (SLNT-1680).
    // Here every connection's event feed never yields, so a wait on it would never end.
    const NoEventsLayer = Layer.effect(
      SealantRuntime,
      Effect.gen(function* () {
        const inner = yield* SealantRuntime;
        return SealantRuntime.of({
          ...inner,
          connect: (target, options) =>
            inner
              .connect(target, options)
              .pipe(Effect.map((session) => ({ ...session, events: Stream.never }))),
        });
      }),
    ).pipe(Layer.provide(TestLayer));

    it.live("stages stdin larger than one write, and answers the script's exit", () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(`${tmpdir()}/sealant-stage-`);
        try {
          // Three writes of stdin, ending part-way through the third.
          const stdin = "x".repeat(2 * 1024 * 1024 + 4096);
          const staged = yield* liveDotfilesStageChannel
            .stage(TARGET, `cat > "${dir}/staged"; exit 3`, stdin)
            .pipe(Effect.provide(NoEventsLayer));

          expect(staged).toEqual({
            supported: true,
            exitCode: 3,
            signal: undefined,
            error: undefined,
          });
          expect(readFileSync(`${dir}/staged`, "utf8")).toBe(stdin);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );

    it.live("answers a refusal that exits before it reads its stdin", () =>
      Effect.gen(function* () {
        const staged = yield* liveDotfilesStageChannel
          .stage(TARGET, "exit 90", "x".repeat(2 * 1024 * 1024))
          .pipe(Effect.provide(NoEventsLayer));

        expect(staged).toMatchObject({ supported: true, exitCode: 90 });
      }),
    );

    it.live("says a cleanup killed by a signal ended by it, with no exit code", () =>
      Effect.gen(function* () {
        const ended = yield* liveDotfilesStageChannel
          .run(TARGET, "kill -9 $$")
          .pipe(Effect.provide(NoEventsLayer));

        expect(ended).toMatchObject({ exitCode: undefined, signal: 9 });
        expect(attachedExitEnded(ended)).toBe("was ended by signal 9");
      }),
    );

    it.live("answers the process-user check's refusal of a user no passwd entry names", () =>
      Effect.gen(function* () {
        const check = yield* liveProcessUserChannel
          .check(TARGET, "sealant-no-such-user")
          .pipe(Effect.provide(NoEventsLayer));

        // The check looks for getent only on the fixed system PATH, which a host such as NixOS
        // keeps it off; there its answer is that it cannot read the entry.
        const hasGetent =
          spawnSync("sh", ["-c", "command -v getent"], { env: { PATH: FIXED_SYSTEM_PATH } })
            .status === 0;
        expect(processUserCheckOutcome(check)).toMatchObject({
          reason: hasGetent ? "unknown-user" : "check-unavailable",
        });
      }),
    );
  });

  describe("a launch's credential files", () => {
    /** The runtime, counting the connections it opens and the commands they start. */
    const counting = () => {
      const counts = { connections: 0, commands: 0 };
      const layer = Layer.effect(
        SealantRuntime,
        Effect.gen(function* () {
          const inner = yield* SealantRuntime;
          return SealantRuntime.of({
            ...inner,
            connect: (target, options) =>
              inner.connect(target, options).pipe(
                Effect.map((session) => {
                  counts.connections += 1;
                  return {
                    ...session,
                    exec: (exec: Parameters<typeof session.exec>[0]) => {
                      counts.commands += 1;
                      return session.exec(exec);
                    },
                    execAttached: (exec: Parameters<typeof session.execAttached>[0]) => {
                      counts.commands += 1;
                      return session.execAttached(exec);
                    },
                  };
                }),
              ),
          });
        }),
      ).pipe(Layer.provide(TestLayer));
      return { counts, layer };
    };

    it.live("writes every file in one command over one connection", () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(`${tmpdir()}/sealant-files-`);
        try {
          const files = [
            file(`${dir}/home/.claude/.credentials.json`, '{"claudeAiOauth":{"accessToken":"a"}}'),
            file(`${dir}/home/.codex/auth.json`, '{"tokens":{"access_token":"b"}}'),
            file(`${dir}/home/.config/gh/hosts.yml`, "github.com:\n  oauth_token: c\n", "640"),
          ];
          const { counts, layer } = counting();
          yield* writeControlCredentialFiles(TARGET, files).pipe(Effect.provide(layer));

          expect(counts).toEqual({ connections: 1, commands: 1 });
          expect(readFileSync(`${dir}/home/.claude/.credentials.json`, "utf8")).toBe(
            '{"claudeAiOauth":{"accessToken":"a"}}',
          );
          expect(readFileSync(`${dir}/home/.codex/auth.json`, "utf8")).toBe(
            '{"tokens":{"access_token":"b"}}',
          );
          expect(statSync(`${dir}/home/.config/gh/hosts.yml`).mode & 0o777).toBe(0o640);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );

    it.live("names the file it refused, with its error, and writes none after it", () =>
      Effect.gen(function* () {
        const dir = mkdtempSync(`${tmpdir()}/sealant-files-`);
        try {
          // `.codex` is a regular file, so the second file's directory cannot be made.
          writeFileSync(`${dir}/.codex`, "");
          const files = [
            file(`${dir}/.claude/.credentials.json`, "a"),
            file(`${dir}/.codex/auth.json`, "b"),
            file(`${dir}/.gemini/token`, "c"),
          ];
          const exit = yield* Effect.exit(
            writeControlCredentialFiles(TARGET, files).pipe(Effect.provide(TestLayer)),
          );

          const error = Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined;
          expect(error).toMatchObject({ code: "credential-file-injection-failed" });
          expect(error instanceof Error ? error.message : "").toMatch(
            new RegExp(
              `^Writing credential file '${dir}/\\.codex/auth\\.json' exited with 1: .*\\.codex`,
              "s",
            ),
          );
          expect(readFileSync(`${dir}/.claude/.credentials.json`, "utf8")).toBe("a");
          expect(existsSync(`${dir}/.gemini`)).toBe(false);
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
  });

  it.live("releases the transport Duplex when the scope finalizes (Scope finalizer ran)", () =>
    Effect.gen(function* () {
      // Spy transport: wraps the local-socket transport and records the Duplex it yielded so we can
      // assert, AFTER the scope closes, that it was destroyed. `connect`'s acquireRelease closes the
      // SealantClient and the transport's own finalizer then tears the socket down — i.e. the chain of
      // finalizers ran. While the scope is OPEN the socket is live; once closed it must be destroyed.
      let openedDuplex: Duplex | undefined;
      const spyTransport: SealantTransportService = {
        open: (target) =>
          localSocketTransport.open(target).pipe(
            Effect.map((duplex) => {
              openedDuplex = duplex;
              return duplex;
            }),
          ),
      };
      const spyLayer = SealantRuntimeLayer.layerNoDeps.pipe(
        Layer.provide(Layer.succeed(SealantTransport, spyTransport)),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET);
          yield* session.health;
          // Inside the scope the transport is live (not yet destroyed).
          expect(openedDuplex?.destroyed).toBe(false);
        }),
      ).pipe(Effect.provide(spyLayer));

      // Scope has closed: the finalizer chain (client.close() + transport release) destroyed the Duplex.
      expect(openedDuplex).toBeDefined();
      expect(openedDuplex?.destroyed).toBe(true);
    }),
  );

  it.live("says a session's connection has gone once its daemon goes", () =>
    Effect.gen(function* () {
      yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const session = yield* runtime.connect(TARGET, { muteEvents: true });
          yield* session.health;
          for (const { child } of spawned) child.kill("SIGKILL");
          yield* session.closed.pipe(Effect.timeout("5 seconds"));
        }),
      ).pipe(Effect.provide(TestLayer));
    }),
  );

  it.live("sends a connection opened muted no events, and the one that reads them every one", () =>
    Effect.gen(function* () {
      const socketPath = yield* Effect.promise(() => spawnDaemon());
      /** Per connection, in the order opened: what sealantd sent it. */
      const taps: Array<{ muteAcknowledged: boolean; eventsAfterMute: number; events: number }> =
        [];
      const sharedDaemon: SealantTransportService = {
        open: () =>
          Effect.acquireRelease(
            Effect.promise(async () => {
              const socket = connect(socketPath);
              await new Promise<void>((resolve) => socket.once("connect", () => resolve()));
              const tap = { muteAcknowledged: false, eventsAfterMute: 0, events: 0 };
              taps.push(tap);
              const decoder = new FrameDecoder();
              socket.on("data", (chunk: Buffer) => {
                for (const message of decoder.push(chunk)) {
                  if (asEvent(message) !== undefined) {
                    tap.events += 1;
                    if (tap.muteAcknowledged) tap.eventsAfterMute += 1;
                  }
                  // The only request answered `accepted` here is the mute.
                  const outcome = asResponse(message)?.outcome?.outcome;
                  if (outcome?.case === "ok" && outcome.value.result.case === "accepted") {
                    tap.muteAcknowledged = true;
                  }
                }
              });
              return socket;
            }),
            (socket) => Effect.sync(() => socket.destroy()),
          ),
      };

      const events = yield* Effect.scoped(
        Effect.gen(function* () {
          const runtime = yield* SealantRuntime;
          const muted = yield* runtime.connect(TARGET, { muteEvents: true });
          const telemetry = yield* runtime.connect(TARGET);
          yield* Effect.promise(() => until(() => taps[0]?.muteAcknowledged === true));
          const accepted = yield* telemetry.exec({
            executable: "/bin/sh",
            args: ["-c", "echo muted"],
            stdin: false,
          });
          const seen = yield* telemetry.events.pipe(
            Stream.filter((event: EventEnvelope) => event.processId === accepted.processId),
            Stream.takeUntil((event: EventEnvelope) => event.payload.case === "processExited"),
            Stream.runCollect,
          );
          // Muted, it still answers.
          yield* muted.health;
          return seen;
        }),
      ).pipe(
        Effect.provide(
          SealantRuntimeLayer.layerNoDeps.pipe(
            Layer.provide(Layer.succeed(SealantTransport, sharedDaemon)),
          ),
        ),
      );

      expect(Array.from(events, (event) => event.payload.case)).toContain("processExited");
      expect(taps[1]?.events).toBeGreaterThan(0);
      expect(taps[0]?.eventsAfterMute).toBe(0);
    }),
  );

  it.live(
    "holds a forward's workspace side back while its reader waits, and delivers all 72 MiB",
    () =>
      Effect.gen(function* () {
        const LARGE = 72 * 1024 * 1024;
        const payload = randomBytes(LARGE);
        let written = 0;
        let wroteAll = false;
        const source = createServer((socket) => {
          socket.on("error", () => undefined);
          const pump = () => {
            while (written < payload.length) {
              const chunk = payload.subarray(written, written + 256 * 1024);
              written += chunk.length;
              if (!socket.write(chunk)) {
                socket.once("drain", pump);
                return;
              }
            }
            socket.end(() => (wroteAll = true));
          };
          pump();
        });
        yield* Effect.promise(
          () => new Promise<void>((resolve) => source.listen(0, "127.0.0.1", resolve)),
        );
        const address = source.address();
        if (address === null || typeof address === "string") throw new Error("no TCP port");

        yield* Effect.gen(function* () {
          const result = yield* Effect.scoped(
            Effect.gen(function* () {
              const runtime = yield* SealantRuntime;
              const session = yield* runtime.connect(TARGET, { muteEvents: true });
              const forward = yield* session.openForward(address.port);
              return yield* Effect.promise(async () => {
                // The reader takes nothing for a while, as a WebSocket client that stopped reading.
                await until(() => wroteAll).catch(() => undefined);
                const writtenWhileWaiting = written;
                const hash = createHash("sha256");
                let received = 0;
                for await (const chunk of forward.channel) {
                  received += chunk.byteLength;
                  hash.update(chunk);
                }
                return { writtenWhileWaiting, received, digest: hash.digest("hex") };
              });
            }),
          ).pipe(Effect.provide(TestLayer));

          expect(result.received).toBe(LARGE);
          expect(result.digest).toBe(createHash("sha256").update(payload).digest("hex"));
          expect(result.writtenWhileWaiting).toBeLessThan(LARGE / 2);
        }).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              source.close();
            }),
          ),
        );
      }),
    60_000,
  );
});

describe("captureFlushReportFromWire", () => {
  it("maps the wire report's uint64 fields to numbers and keeps optional fields optional", () => {
    expect(
      captureFlushReportFromWire(
        create(CaptureStatusReportSchema, {
          epoch: 3n,
          worktreeId: "wt_1",
          pending: 0n,
          stagedBytes: 12n,
          uploadedObjects: 2n,
          uploadedBytes: 4096n,
          registered: 2n,
          fenced: false,
          paused: false,
        }),
      ),
    ).toEqual({
      epoch: 3,
      worktreeId: "wt_1",
      pending: 0,
      stagedBytes: 12,
      uploadedObjects: 2,
      uploadedBytes: 4096,
      registered: 2,
      fenced: false,
      paused: false,
      refused: [],
      // Plain proto3 scalars on the 0.19.0 wire: always carried, so always read.
      complete: false,
      pendingBulk: 0,
      pendingBytes: 0,
      repairing: false,
      bulkBuilding: false,
      ownerMap: false,
    });
    expect(
      captureFlushReportFromWire(
        create(CaptureStatusReportSchema, {
          epoch: 1n,
          worktreeId: "wt_1",
          headN: 7n,
          pending: 1n,
          stagedBytes: 0n,
          uploadedObjects: 0n,
          uploadedBytes: 0n,
          registered: 0n,
          fenced: true,
          paused: true,
          lastSnapUnixMs: 1_757_760_000_000n,
          refused: [CaptureClass.BULK, CaptureClass.UNSPECIFIED, CaptureClass.SMALL],
        }),
      ),
    ).toMatchObject({
      headN: 7,
      fenced: true,
      paused: true,
      lastSnapUnixMs: 1_757_760_000_000,
      refused: ["bulk", "small"],
    });
  });
});

describe("captureFlushReportFromWire past the pinned wire", () => {
  const base = create(CaptureStatusReportSchema, {
    epoch: 2n,
    worktreeId: "wt_1",
    pending: 0n,
    stagedBytes: 0n,
    uploadedObjects: 0n,
    uploadedBytes: 0n,
    registered: 5n,
    fenced: false,
    paused: false,
  });

  // Decision 17: sealantd 27–30 stamp every answer with the executor's own position.
  it("reads the executor-origin stamp, and drops an incomplete one", () => {
    const stamped = {
      ...base,
      headN: 7n,
      launch: "launch-1",
      bootId: "0123456789abcdef0123456789abcdef",
      bootGeneration: 2n,
      observation: 41n,
    };
    expect(captureFlushReportFromWire(stamped).origin).toEqual({
      epoch: 2,
      launch: "launch-1",
      bootId: "0123456789abcdef0123456789abcdef",
      bootGeneration: 2,
      observation: 41,
      headN: 7,
    });
    // A daemon that names no launch (its plan named none), or predates the stamp: no position.
    const { launch: _launch, ...unnamed } = stamped;
    expect(captureFlushReportFromWire(unnamed).origin).toBeUndefined();
    expect(captureFlushReportFromWire(base).origin).toBeUndefined();
  });

  it("reads every field a newer daemon reports (sealantd 13-25 and the snap failure)", () => {
    // Every field a 0.19.0 daemon reports, as the typed message carries it.
    const newer = {
      ...base,
      pendingBulk: 1n,
      pendingBytes: 2048n,
      complete: false,
      incompleteReason: "snapshot-failed",
      unreadable: 3n,
      carried: 2n,
      unreadablePaths: ["tree/a/deep", ".git/index.lock", "harness/x"],
      registerRefused: "missing-objects",
      registerRefusedN: 9n,
      registerMissing: ["obj/ab12", "obj/cd34"],
      registerRefusals: 4n,
      repairing: true,
      bulkBuilding: true,
      snaps: [
        create(CaptureClassSnapsSchema, {
          class: CaptureClass.SMALL,
          snapsFailed: 12n,
          lastSnapError: "File name too long (os error 36): tree/aaaa…",
          snapFailingSinceUnixMs: 1_757_760_000_000n,
        }),
        create(CaptureClassSnapsSchema, { class: CaptureClass.BULK, snapsFailed: 1n }),
        create(CaptureClassSnapsSchema, {
          class: CaptureClass.UNSPECIFIED,
          snapsFailed: 5n,
          lastSnapError: "unknown class",
        }),
      ],
    };
    expect(captureFlushReportFromWire(newer)).toEqual({
      epoch: 2,
      worktreeId: "wt_1",
      pending: 0,
      stagedBytes: 0,
      uploadedObjects: 0,
      uploadedBytes: 0,
      registered: 5,
      fenced: false,
      paused: false,
      refused: [],
      pendingBulk: 1,
      pendingBytes: 2048,
      complete: false,
      incompleteReason: "snapshot-failed",
      unreadable: 3,
      carried: 2,
      unreadablePaths: ["tree/a/deep", ".git/index.lock", "harness/x"],
      registerRefused: "missing-objects",
      registerRefusedN: 9,
      registerMissing: ["obj/ab12", "obj/cd34"],
      registerRefusals: 4,
      repairing: true,
      bulkBuilding: true,
      // Per class; an entry of an unknown class is dropped.
      snaps: [
        {
          class: "small",
          snapsFailed: 12,
          lastSnapError: "File name too long (os error 36): tree/aaaa…",
          snapFailingSinceUnixMs: 1_757_760_000_000,
        },
        { class: "bulk", snapsFailed: 1 },
      ],
      // Derived for consumers that read one error: the class failing longest, the sum.
      lastSnapError: "File name too long (os error 36): tree/aaaa…",
      snapFailingSinceUnixMs: 1_757_760_000_000,
      snapsFailed: 13,
      ownerMap: false,
    });
  });

  // sealantd 31: a capture step past its bound, forwarded with every other field past the pin —
  // the origin stamp (27–30) included — by the one structural reader every path uses.
  it("reads a step past its bound beside the origin stamp and every other newer field", () => {
    const overdue = create(CaptureOverdueSchema, {
      step: "small snap › git cat-file --batch-check",
      startedUnixMs: 1_757_760_000_000n,
      runningMs: 95_000n,
      boundMs: 60_000n,
    });
    const newest = {
      ...base,
      headN: 7n,
      complete: false,
      incompleteReason: "in-progress",
      pendingBytes: 0n,
      pendingBulk: 0n,
      launch: "launch-1",
      bootId: "boot-1",
      bootGeneration: 2n,
      observation: 41n,
      overdue,
    };
    expect(captureFlushReportFromWire(newest)).toEqual({
      repairing: false,
      bulkBuilding: false,
      ownerMap: false,
      epoch: 2,
      worktreeId: "wt_1",
      headN: 7,
      pending: 0,
      stagedBytes: 0,
      uploadedObjects: 0,
      uploadedBytes: 0,
      registered: 5,
      fenced: false,
      paused: false,
      refused: [],
      complete: false,
      incompleteReason: "in-progress",
      pendingBytes: 0,
      pendingBulk: 0,
      origin: {
        epoch: 2,
        launch: "launch-1",
        bootId: "boot-1",
        bootGeneration: 2,
        observation: 41,
        headN: 7,
      },
      overdue: {
        step: "small snap › git cat-file --batch-check",
        startedUnixMs: 1_757_760_000_000,
        runningMs: 95_000,
        boundMs: 60_000,
      },
    });
    // Nothing past its bound, or a report that names no step: nothing overdue is reported.
    expect("overdue" in captureFlushReportFromWire(base)).toBe(false);
    const unnamed = { ...base, overdue: create(CaptureOverdueSchema, { ...overdue, step: "" }) };
    expect("overdue" in captureFlushReportFromWire(unnamed)).toBe(false);
  });

  it("reads whether the executor booted under an owner map (sealantd 32)", () => {
    expect(captureFlushReportFromWire({ ...base, ownerMap: true }).ownerMap).toBe(true);
    // A plain proto3 scalar: false from a daemon without a map, or one that predates the field.
    expect(captureFlushReportFromWire(base).ownerMap).toBe(false);
  });

  // sealantd 33 (ADR-0016): each root of a session that holds repositories.
  it("reads each root's own status, and none with a main root alone", () => {
    const report = captureFlushReportFromWire({
      ...base,
      pending: 3n,
      roots: [
        create(CaptureRootStatusSchema, {
          name: "",
          path: "/workspace/repo",
          status: { ...base, pending: 1n },
        }),
        create(CaptureRootStatusSchema, {
          name: "api",
          path: "/workspace/repo/api",
          status: create(CaptureStatusReportSchema, {
            epoch: 4n,
            worktreeId: "wt_api",
            pending: 2n,
            fenced: true,
            incompleteReason: "fenced",
          }),
        }),
      ],
    });
    expect(report.pending).toBe(3);
    expect(report.roots).toEqual([
      {
        name: "",
        path: "/workspace/repo",
        status: captureFlushReportFromWire({ ...base, pending: 1n }),
      },
      {
        name: "api",
        path: "/workspace/repo/api",
        status: expect.objectContaining({
          epoch: 4,
          worktreeId: "wt_api",
          pending: 2,
          fenced: true,
          complete: false,
          incompleteReason: "fenced",
        }),
      },
    ]);
    expect("roots" in captureFlushReportFromWire(base)).toBe(false);
  });

  it("leaves every field the message does not carry absent, and empty text and lists absent", () => {
    const report = captureFlushReportFromWire(base);
    // `complete`, `pendingBulk`, `pendingBytes`, `repairing`, `bulkBuilding` and `ownerMap` are plain proto3
    // scalars on the 0.19.0 wire: a decoded message always carries them (a daemon before 0.19.0
    // reads as `complete: false`, which is never taken as saved).
    for (const key of [
      "incompleteReason",
      "unreadable",
      "carried",
      "unreadablePaths",
      "registerRefused",
      "registerRefusedN",
      "registerMissing",
      "registerRefusals",
      "snaps",
      "lastSnapError",
      "snapFailingSinceUnixMs",
      "snapsFailed",
      "overdue",
    ]) {
      expect(key in report).toBe(false);
    }
    // proto3 defaults for a string or a repeated field say nothing; they stay absent.
    const blank = {
      ...base,
      incompleteReason: "",
      registerRefused: "",
      lastSnapError: "",
      unreadablePaths: [],
      registerMissing: [],
      snaps: [],
    };
    expect(captureFlushReportFromWire(blank)).toEqual(captureFlushReportFromWire(base));
  });
});

describe("snapFailureSummary", () => {
  it("names the class failing longest, the earliest start and the sum of failed snaps", () => {
    expect(
      snapFailureSummary([
        {
          class: "small",
          snapsFailed: 2,
          lastSnapError: "newer",
          snapFailingSinceUnixMs: 2_000,
        },
        {
          class: "bulk",
          snapsFailed: 5,
          lastSnapError: "older",
          snapFailingSinceUnixMs: 1_000,
        },
      ]),
    ).toEqual({
      lastSnapError: "older",
      snapFailingSinceUnixMs: 1_000,
      snapsFailed: 7,
    });
    // A failing class without a start counts as the newest.
    expect(
      snapFailureSummary([
        { class: "small", snapsFailed: 1, lastSnapError: "no start" },
        {
          class: "bulk",
          snapsFailed: 1,
          lastSnapError: "started",
          snapFailingSinceUnixMs: 9,
        },
      ]),
    ).toEqual({
      lastSnapError: "started",
      snapFailingSinceUnixMs: 9,
      snapsFailed: 2,
    });
    expect(
      snapFailureSummary([{ class: "small", snapsFailed: 1, lastSnapError: "no start" }]),
    ).toEqual({ lastSnapError: "no start", snapsFailed: 1 });
  });

  it("derives no error while no class is failing, and nothing from absent snaps", () => {
    expect(
      snapFailureSummary([
        { class: "small", snapsFailed: 3 },
        { class: "bulk", snapsFailed: 0 },
      ]),
    ).toEqual({ snapsFailed: 3 });
    expect(snapFailureSummary(undefined)).toEqual({});
  });
});

describe("captureReplanReportFromWire", () => {
  it("maps the wire report's uint64 fields to numbers and keeps optional fields optional", () => {
    expect(
      captureReplanReportFromWire(
        create(CaptureReplannedSchema, {
          worktreeId: "wt_1",
          epoch: 2n,
          filesWritten: 9n,
          bytesWritten: 213_000n,
          filesSkipped: 418n,
          bytesSkipped: 1_510_000n,
          removed: 1n,
          unchanged: false,
        }),
      ),
    ).toEqual({
      worktreeId: "wt_1",
      epoch: 2,
      filesWritten: 9,
      bytesWritten: 213_000,
      filesSkipped: 418,
      bytesSkipped: 1_510_000,
      removed: 1,
      unchanged: false,
    });
    expect(
      captureReplanReportFromWire(
        create(CaptureReplannedSchema, {
          worktreeId: "wt_1",
          epoch: 2n,
          headN: 7n,
          headCaptureId: "cap_7",
          filesWritten: 0n,
          bytesWritten: 0n,
          filesSkipped: 0n,
          bytesSkipped: 0n,
          removed: 0n,
          unchanged: true,
        }),
      ),
    ).toMatchObject({ headN: 7, headCaptureId: "cap_7", unchanged: true });
  });

  it("names what happened to each repository, and an outcome it does not know as unknown", () => {
    const base = { name: "api", path: "/workspace/repo/api", worktreeId: "wt_api", epoch: 2n };
    const outcomes = (values: readonly CaptureRepositoryOutcome[]) =>
      captureReplanReportFromWire(
        create(CaptureReplannedSchema, {
          worktreeId: "wt_1",
          epoch: 2n,
          repositories: values.map((outcome) => ({ ...base, outcome })),
        }),
      ).repositories?.map((repository) => repository.outcome);
    expect(
      outcomes([
        CaptureRepositoryOutcome.UNCHANGED,
        CaptureRepositoryOutcome.MATERIALISED,
        CaptureRepositoryOutcome.ADOPTED,
        CaptureRepositoryOutcome.RESUMED,
        CaptureRepositoryOutcome.STOPPED,
        CaptureRepositoryOutcome.FAILED,
        CaptureRepositoryOutcome.UNSPECIFIED,
      ]),
    ).toEqual(["unchanged", "materialised", "adopted", "resumed", "stopped", "failed", "unknown"]);
    expect(outcomes([])).toBeUndefined();
    expect(
      captureReplanReportFromWire(
        create(CaptureReplannedSchema, {
          worktreeId: "wt_1",
          epoch: 2n,
          repositories: [
            { ...base, outcome: CaptureRepositoryOutcome.ADOPTED, headN: 1n, headCaptureId: "cap" },
            {
              ...base,
              outcome: CaptureRepositoryOutcome.FAILED,
              errorCode: "not_a_repository",
              error: "it holds a file",
            },
          ],
        }),
      ).repositories,
    ).toEqual([
      { ...base, epoch: 2, outcome: "adopted", headN: 1, headCaptureId: "cap" },
      {
        ...base,
        epoch: 2,
        outcome: "failed",
        errorCode: "not_a_repository",
        error: "it holds a file",
      },
    ]);
  });
});
