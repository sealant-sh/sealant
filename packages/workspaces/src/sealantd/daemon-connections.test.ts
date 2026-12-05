/**
 * `DaemonConnections` over a scripted daemon. Every call here is a `bindMount` whose mount path
 * says how the daemon answers it: `ok`, `refused` (a daemon refusal), `transport` (the connection
 * broke), `unexpected` (an SDK failure nothing classified), `hang` (no answer), or `gate:<n>` (it
 * answers once `n` calls are in flight at once, so only calls on separate connections get one).
 */
import { describe, expect, it } from "@effect/vitest";
import { Context, Deferred, Effect, Exit, Fiber, Layer, Scope, Stream } from "effect";
import { TestClock } from "effect/testing";

import * as DaemonConnectionsLayer from "./daemon-connections/layer.js";
import {
  DAEMON_CONNECTION_LIMITS,
  type DaemonAddress,
  DaemonConnections,
} from "./daemon-connections/service.js";
import {
  SealantControlError,
  type SealantError,
  SealantRuntime,
  type SealantSession,
  SealantUnexpectedError,
  TransportError,
} from "./runtime/service.js";

interface FakeConnection {
  readonly id: number;
  closed: boolean;
  /** It was opened with its events muted: sealantd sends it none. */
  readonly muted: boolean;
  /** The daemon closes this connection. */
  readonly hangUp: Deferred.Deferred<void>;
}

const ADDRESS: DaemonAddress = {
  instance: "run_1",
  target: { kind: "unix-socket", socketPath: "/run/sealant/control.sock" },
};

const unscripted = (call: string) => () => Effect.die(`unscripted call ${call}`);

const fakeDaemon = Effect.sync(() => {
  const opened: FakeConnection[] = [];
  const gates = new Map<number, { arrived: number; open: Deferred.Deferred<void> }>();
  /** A `hang` call reached the daemon. */
  const hanging = Deferred.makeUnsafe<void>();

  const answer = (mountPath: string): Effect.Effect<void, SealantError> => {
    if (mountPath === "ok") return Effect.void;
    if (mountPath === "refused") {
      return Effect.fail(
        new SealantControlError({ operation: "bindMount", code: 3, message: "no such mount" }),
      );
    }
    if (mountPath === "transport") {
      return Effect.fail(
        new TransportError({ operation: "bindMount", message: "bridge closed", cause: 0 }),
      );
    }
    if (mountPath === "unexpected") {
      return Effect.fail(
        new SealantUnexpectedError({ operation: "bindMount", message: "?", cause: 0 }),
      );
    }
    if (mountPath === "hang")
      return Deferred.succeed(hanging, undefined).pipe(Effect.andThen(Effect.never));
    const expected = Number(mountPath.slice("gate:".length));
    return Effect.suspend(() => {
      const gate = gates.get(expected) ?? { arrived: 0, open: Deferred.makeUnsafe<void>() };
      gates.set(expected, gate);
      gate.arrived += 1;
      return gate.arrived >= expected
        ? Deferred.succeed(gate.open, undefined)
        : Deferred.await(gate.open);
    }).pipe(Effect.asVoid);
  };

  const sessionOf = (connection: FakeConnection): SealantSession => ({
    health: Effect.die("unscripted call health"),
    capabilities: Effect.die("unscripted call capabilities"),
    exec: unscripted("exec"),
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
    bindMount: (mountPath) => answer(mountPath),
    captureFlush: unscripted("captureFlush"),
    captureStatus: unscripted("captureStatus"),
    captureReplan: unscripted("captureReplan"),
    dotfilesApply: unscripted("dotfilesApply"),
    shutdown: unscripted("shutdown"),
    // As the client ends a muted connection's events at once.
    events: connection.muted
      ? Stream.empty
      : Stream.fromEffectDrain(Deferred.await(connection.hangUp)),
    replaySpooledEvents: Effect.die("unscripted call replaySpooledEvents"),
    claimSpooledEvents: () => Effect.die("unscripted call claimSpooledEvents"),
    ackLiveEvents: () => Effect.die("unscripted call ackLiveEvents"),
    ackSpooledEvents: Effect.die("unscripted call ackSpooledEvents"),
    eventsReadThrough: Effect.die("unscripted call eventsReadThrough"),
    closed: Deferred.await(connection.hangUp),
  });

  const runtime = SealantRuntime.of({
    connect: (_target, options) =>
      Effect.acquireRelease(
        Effect.sync(() => {
          const connection: FakeConnection = {
            id: opened.length + 1,
            closed: false,
            muted: options?.muteEvents === true,
            hangUp: Deferred.makeUnsafe<void>(),
          };
          opened.push(connection);
          return connection;
        }),
        (connection) =>
          Effect.sync(() => {
            connection.closed = true;
          }),
      ).pipe(Effect.map(sessionOf)),
    openForwardConnection: unscripted("openForwardConnection"),
  });

  return { opened, hanging, layer: Layer.succeed(SealantRuntime, runtime) };
});

/** The service over a fresh scripted daemon, built in the test's own scope. */
const setup = Effect.gen(function* () {
  const daemon = yield* fakeDaemon;
  const context = yield* Layer.build(
    DaemonConnectionsLayer.layer.pipe(Layer.provide(daemon.layer)),
  );
  const connections = Context.get(context, DaemonConnections);
  const bind = (mountPath: string, address: DaemonAddress = ADDRESS) =>
    connections.withSession(address, (rpc) => rpc.bindMount(mountPath, ""));
  const open = () => daemon.opened.filter((connection) => !connection.closed);
  return { connections, bind, opened: daemon.opened, hanging: daemon.hanging, open };
});

describe("DaemonConnections", () => {
  it.effect("runs calls at once on connections of their own, up to the pool's size", () =>
    Effect.gen(function* () {
      const { bind, opened } = yield* setup;
      const limit = DAEMON_CONNECTION_LIMITS.perDaemon;
      // Every call answers once `limit` are in flight: on one shared connection none would.
      yield* Effect.all(
        Array.from({ length: limit + 2 }, () => bind(`gate:${String(limit)}`)),
        { concurrency: "unbounded" },
      );
      expect(opened.map((connection) => connection.id)).toEqual([1, 2, 3, 4]);
    }),
  );

  it.effect("reuses one connection, muted, for calls one after another", () =>
    Effect.gen(function* () {
      const { bind, opened } = yield* setup;
      yield* bind("ok");
      yield* bind("ok");
      yield* bind("ok");
      expect(opened).toHaveLength(1);
      expect(opened[0]?.closed).toBe(false);
      expect(opened[0]?.muted).toBe(true);
    }),
  );

  it.effect("closes a connection whose call broke it, and opens a new one for the next", () =>
    Effect.gen(function* () {
      const { bind, opened, open } = yield* setup;
      for (const broken of ["transport", "unexpected"]) {
        const failed = yield* Effect.exit(bind(broken));
        expect(Exit.isFailure(failed)).toBe(true);
      }
      yield* bind("ok");
      expect(opened).toHaveLength(3);
      expect(open().map((connection) => connection.id)).toEqual([3]);
    }),
  );

  it.effect("keeps a connection the daemon answered, a refusal or the caller's own failure", () =>
    Effect.gen(function* () {
      const { connections, bind, opened } = yield* setup;
      const refused = yield* Effect.flip(bind("refused"));
      expect(refused).toBeInstanceOf(SealantControlError);
      const own = yield* Effect.flip(
        connections.withSession(ADDRESS, () => Effect.fail("the caller's own")),
      );
      expect(own).toBe("the caller's own");
      yield* bind("ok");
      expect(opened).toHaveLength(1);
      expect(opened[0]?.closed).toBe(false);
    }),
  );

  it.effect("closes the connection of an interrupted call, whose request may be in flight", () =>
    Effect.gen(function* () {
      const { bind, opened, open, hanging } = yield* setup;
      const hung = yield* Effect.forkChild(bind("hang"));
      yield* Deferred.await(hanging);
      yield* Fiber.interrupt(hung);
      expect(opened[0]?.closed).toBe(true);
      yield* bind("ok");
      expect(open().map((connection) => connection.id)).toEqual([2]);
    }),
  );

  it.effect("never hands out a connection the daemon closed while it sat idle", () =>
    Effect.gen(function* () {
      const { bind, opened, open } = yield* setup;
      yield* bind("ok");
      yield* Deferred.succeed(opened[0]!.hangUp, undefined);
      yield* Effect.yieldNow;
      yield* bind("ok");
      expect(opened).toHaveLength(2);
      expect(open().map((connection) => connection.id)).toEqual([2]);
    }),
  );

  it.effect("gives a relaunched executor connections of its own, even at the same address", () =>
    Effect.gen(function* () {
      const { connections, bind, opened, open } = yield* setup;
      yield* bind("ok");
      yield* bind("ok", { ...ADDRESS, instance: "run_2" });
      expect(opened).toHaveLength(2);
      yield* connections.evict("run_1");
      expect(open().map((connection) => connection.id)).toEqual([2]);
    }),
  );

  it.effect("closes a daemon's connections once they sit idle past the limit", () =>
    Effect.gen(function* () {
      const { bind, open } = yield* setup;
      yield* Effect.all([bind("gate:2"), bind("gate:2")], { concurrency: "unbounded" });
      expect(open()).toHaveLength(2);
      yield* TestClock.adjust(DAEMON_CONNECTION_LIMITS.idle);
      expect(open()).toHaveLength(0);
    }),
  );

  it.effect("closes every connection when its layer's scope closes", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { bind, opened, open } = yield* Effect.provideService(setup, Scope.Scope, scope);
      yield* bind("ok");
      expect(open()).toHaveLength(1);
      yield* Scope.close(scope, Exit.void);
      expect(opened[0]?.closed).toBe(true);
    }),
  );
});
