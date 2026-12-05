/**
 * `execInWorkspace` and `readWorkspaceFileUnredacted` against a scripted daemon: a command that
 * never answers is given up at its bound and its connection released, and a file read for
 * credential sync-back comes back byte for byte over the attached channel, token included, never
 * through the recorded (masked) output.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Redacted, Stream } from "effect";

import {
  SealantRuntime,
  type SealantAttachedExit,
  type SealantExecOptions,
  type SealantSession,
} from "./runtime/service.js";
import {
  EXEC_IN_WORKSPACE_TIMEOUT_MS,
  ExecInWorkspaceTimeout,
  sealantTargetForDockerContainer,
  WorkspaceFileReadError,
  execInWorkspace,
  readWorkspaceFileUnredacted,
} from "./target.js";

const target = sealantTargetForDockerContainer("c1");

/** A Claude login as the CLI writes it; `sk-` is a shape the daemon's recorded output masks. */
const LOGIN = '{"claudeAiOauth":{"accessToken":"sk-ant-oat01-AAAAAAAAAAAAAAAAAAAAAAAA"}}';

interface Script {
  /** `exec` never answers. */
  readonly execHangs?: boolean;
  /** The attached process's output, chunk by chunk; with `hang`, it never ends. */
  readonly attached?: readonly string[] | "hang";
  readonly attachedExit?: SealantAttachedExit;
}

const unscripted = (name: string) => () => Effect.die(`unscripted call ${name}`);

const fakeDaemon = (script: Script) => {
  const world = {
    connections: 0,
    released: 0,
    exec: [] as SealantExecOptions[],
    attached: [] as Omit<SealantExecOptions, "stdin" | "background" | "user">[],
  };
  const session: SealantSession = {
    health: Effect.die("unscripted call health"),
    capabilities: Effect.die("unscripted call capabilities"),
    exec: (options) =>
      Effect.sync(() => world.exec.push(options)).pipe(
        Effect.andThen(script.execHangs === true ? Effect.never : Effect.die("exec answered")),
      ),
    execAttached: (options) =>
      Effect.sync(() => {
        world.attached.push(options);
        const output =
          script.attached === "hang"
            ? Stream.never
            : Stream.fromIterable(script.attached ?? []).pipe(
                Stream.map((text) => new TextEncoder().encode(text)),
              );
        return {
          processId: "proc_1",
          output,
          exit: Effect.succeed(script.attachedExit ?? { exitCode: 0 }),
        };
      }),
    writeStdin: unscripted("writeStdin"),
    closeStdin: unscripted("closeStdin"),
    signalProcess: unscripted("signalProcess"),
    signalSession: unscripted("signalSession"),
    openSession: unscripted("openSession"),
    closeSession: unscripted("closeSession"),
    resizePty: unscripted("resizePty"),
    listSessions: Effect.die("unscripted call listSessions"),
    writeSessionInput: unscripted("writeSessionInput"),
    sessionOutputWindow: unscripted("sessionOutputWindow"),
    followSessionOutput: () => Stream.die("unscripted call followSessionOutput"),
    openForward: unscripted("openForward"),
    closeForward: unscripted("closeForward"),
    bindMount: unscripted("bindMount"),
    captureFlush: unscripted("captureFlush"),
    captureStatus: unscripted("captureStatus"),
    captureReplan: unscripted("captureReplan"),
    dotfilesApply: unscripted("dotfilesApply"),
    shutdown: unscripted("shutdown"),
    events: Stream.never,
    replaySpooledEvents: Effect.die("unscripted call replaySpooledEvents"),
    claimSpooledEvents: unscripted("claimSpooledEvents"),
    ackSpooledEvents: Effect.die("unscripted call ackSpooledEvents"),
    ackLiveEvents: unscripted("ackLiveEvents"),
    eventsReadThrough: Effect.die("unscripted call eventsReadThrough"),
    closed: Effect.never,
  };
  const layer = Layer.succeed(
    SealantRuntime,
    SealantRuntime.of({
      connect: () =>
        Effect.acquireRelease(
          Effect.sync(() => {
            world.connections += 1;
            return session;
          }),
          () => Effect.sync(() => (world.released += 1)),
        ),
      openForwardConnection: unscripted("openForwardConnection"),
    }),
  );
  return { world, layer };
};

describe("execInWorkspace", () => {
  it.live("gives up a command that never answers at its bound and releases its connection", () =>
    Effect.gen(function* () {
      const daemon = fakeDaemon({ execHangs: true });
      const exit = yield* execInWorkspace(target, {
        executable: "sleep",
        timeoutMillis: 50,
      }).pipe(Effect.provide(daemon.layer), Effect.exit);
      expect(exit).toStrictEqual(
        Exit.fail(
          new ExecInWorkspaceTimeout({
            executable: "sleep",
            timeoutMillis: 50,
          }),
        ),
      );
      expect(daemon.world.released).toBe(daemon.world.connections);
      // The daemon is told the same bound, so it ends the process too.
      expect(daemon.world.exec[0]?.timeoutMillis).toBe(50);
    }),
  );

  it.live("bounds a command by default, and tells the daemon the same bound", () =>
    Effect.gen(function* () {
      const daemon = fakeDaemon({ execHangs: true });
      const fiber = yield* execInWorkspace(target, {
        executable: "sleep",
      }).pipe(Effect.provide(daemon.layer), Effect.forkChild);
      while (daemon.world.exec.length === 0) yield* Effect.sleep("5 millis");
      expect(daemon.world.exec[0]?.timeoutMillis).toBe(EXEC_IN_WORKSPACE_TIMEOUT_MS);
      yield* Fiber.interrupt(fiber);
      expect(daemon.world.released).toBe(1);
    }),
  );
});

describe("readWorkspaceFileUnredacted", () => {
  it.live("reads a login byte for byte over the attached channel, token included", () =>
    Effect.gen(function* () {
      // Split mid-token, as a socket may deliver it.
      const daemon = fakeDaemon({
        attached: [LOGIN.slice(0, 40), LOGIN.slice(40)],
      });
      const read = yield* readWorkspaceFileUnredacted(
        target,
        "$HOME/.claude/.credentials.json",
      ).pipe(Effect.provide(daemon.layer));
      expect(Redacted.value(read)).toBe(LOGIN);
      // Nothing of it can reach a log: the value prints as redacted.
      expect(JSON.stringify({ read })).not.toContain("sk-ant");
      // The recorded (masked) output is never read.
      expect(daemon.world.exec).toEqual([]);
      expect(daemon.world.attached).toEqual([
        {
          executable: "sh",
          args: ["-c", 'exec cat -- "$HOME/.claude/.credentials.json" 2>/dev/null'],
          timeoutMillis: 30_000,
        },
      ]);
      expect(daemon.world.released).toBe(1);
    }),
  );

  it.live("refuses a file that is missing (cat exits non-zero)", () =>
    Effect.gen(function* () {
      const daemon = fakeDaemon({
        attached: [],
        attachedExit: { exitCode: 1 },
      });
      const exit = yield* readWorkspaceFileUnredacted(target, "$HOME/missing").pipe(
        Effect.provide(daemon.layer),
        Effect.exit,
      );
      expect(exit).toStrictEqual(
        Exit.fail(
          new WorkspaceFileReadError({
            path: "$HOME/missing",
            reason: "the read exited with code 1",
          }),
        ),
      );
    }),
  );

  it.live("refuses a file larger than its bound rather than hold it", () =>
    Effect.gen(function* () {
      const daemon = fakeDaemon({ attached: ["x".repeat(8), "y".repeat(8)] });
      const exit = yield* readWorkspaceFileUnredacted(target, "$HOME/big", {
        maxBytes: 10,
      }).pipe(Effect.provide(daemon.layer), Effect.exit);
      expect(exit).toStrictEqual(
        Exit.fail(
          new WorkspaceFileReadError({
            path: "$HOME/big",
            reason: "it is larger than 10 bytes",
          }),
        ),
      );
    }),
  );

  it.live("gives up a read that never ends at its bound", () =>
    Effect.gen(function* () {
      const daemon = fakeDaemon({ attached: "hang" });
      const exit = yield* readWorkspaceFileUnredacted(target, "$HOME/f", {
        timeoutMillis: 50,
      }).pipe(Effect.provide(daemon.layer), Effect.exit);
      expect(exit).toStrictEqual(
        Exit.fail(new ExecInWorkspaceTimeout({ executable: "cat", timeoutMillis: 50 })),
      );
      expect(daemon.world.released).toBe(1);
    }),
  );
});
