/**
 * `execInWorkspace` against a scripted daemon: a command that never answers is given up at its
 * bound and its connection released.
 */
import { describe, expect, it } from "@effect/vitest";
import { Effect, Exit, Fiber, Layer, Stream } from "effect";

import { SealantRuntime, type SealantExecOptions, type SealantSession } from "./runtime/service.js";
import {
  EXEC_IN_WORKSPACE_TIMEOUT_MS,
  ExecInWorkspaceTimeout,
  sealantTargetForDockerContainer,
  execInWorkspace,
} from "./target.js";

const target = sealantTargetForDockerContainer("c1");

interface Script {
  /** `exec` never answers. */
  readonly execHangs?: boolean;
}

const unscripted = (name: string) => () => Effect.die(`unscripted call ${name}`);

const fakeDaemon = (script: Script) => {
  const world = {
    connections: 0,
    released: 0,
    exec: [] as SealantExecOptions[],
  };
  const session: SealantSession = {
    health: Effect.die("unscripted call health"),
    capabilities: Effect.die("unscripted call capabilities"),
    exec: (options) =>
      Effect.sync(() => world.exec.push(options)).pipe(
        Effect.andThen(script.execHangs === true ? Effect.never : Effect.die("exec answered")),
      ),
    execAttached: unscripted("execAttached"),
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
