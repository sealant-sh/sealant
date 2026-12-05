import http from "node:http";

import { afterEach, describe, expect, it } from "@effect/vitest";
import { Effect } from "effect";
import { WebSocketServer } from "ws";

import * as SealantRuntimeLayer from "../../sealantd/runtime/layer.js";
import { SealantControlError, SealantRuntime } from "../../sealantd/runtime/service.js";
import { BoatReadinessError } from "../../worker/boat-readiness/service.js";
import { LaunchRetainedError } from "../launch-retention.js";
import { sealantRefusalBehind } from "./adapter.js";
import { BoatSecret } from "./config.js";
import { BoatExecutionError } from "./execution/shared.js";
import { createBoatGuestTransport } from "./execution/transport.js";
import { boatLaunchDiagnostic } from "./launch-diagnostics.js";

const secret = (value: string) => {
  const parsed = BoatSecret.parse(value);
  if (!parsed.ok) throw parsed.error;
  return parsed.value;
};
const unused = async (): Promise<never> => {
  throw new Error("the probe must not contact the provider");
};

const servers: http.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((done) => {
          server.closeAllConnections();
          server.close(() => done());
        }),
    ),
  );
});

/** A control frontend: refuses the upgrade with `refusal`, or accepts it and closes on first data. */
const frontend = async (refusal?: { readonly status: number; readonly body: string }) => {
  const server = http.createServer();
  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    if (refusal !== undefined) {
      socket.end(
        `HTTP/1.1 ${String(refusal.status)} Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${String(Buffer.byteLength(refusal.body))}\r\nConnection: close\r\n\r\n${refusal.body}`,
      );
      return;
    }
    sockets.handleUpgrade(request, socket, head, (websocket) => {
      websocket.once("message", () => websocket.terminate());
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the server is not on TCP");
  return `http://127.0.0.1:${String(address.port)}`;
};

const probeFailure = (origin: string) =>
  Effect.gen(function* () {
    const runtime = yield* SealantRuntime;
    const transport = createBoatGuestTransport(
      { get: unused, execute: unused, hostControl: unused },
      runtime,
    );
    return yield* Effect.promise(() =>
      Effect.runPromise(
        transport.probe({ origin, cookie: secret("local-cookie-only") }, secret("a".repeat(64))),
      ).then(
        () => undefined,
        (error: unknown) => error,
      ),
    );
  }).pipe(Effect.provide(SealantRuntimeLayer.layer));

describe("Boat control probe failure", () => {
  it.live.each([
    {
      name: "a refused upgrade's status and classified reason",
      refusal: { status: 503, body: JSON.stringify({ error: "control-unavailable" }) },
      control: { operation: "open", status: 503, reason: "control-unavailable" },
    },
    {
      name: "a refused upgrade's status, never its free text",
      refusal: { status: 503, body: JSON.stringify({ error: "The Daemon Said No" }) },
      control: { operation: "open", status: 503 },
    },
    {
      name: "the operation a daemon closed on",
      refusal: undefined,
      control: { operation: "health" },
    },
  ])("keeps $name in the readiness diagnostic", ({ refusal, control }) =>
    Effect.gen(function* () {
      const failure = yield* probeFailure(yield* Effect.promise(() => frontend(refusal)));
      expect(failure).toBeInstanceOf(BoatExecutionError);
      const diagnostic = boatLaunchDiagnostic(failure, "readiness");
      expect(diagnostic).toEqual({
        step: "readiness",
        errorClass: "TransportError",
        code: "transport-unavailable",
        control,
      });
      // The readiness boundary's message is what the runtime row keeps.
      expect(new BoatReadinessError({ code: "unavailable", diagnostic }).message).toContain(
        JSON.stringify(control),
      );
    }),
  );

  it("keeps the operation and code of a daemon's own refusal after readiness, never its message", () => {
    // VM 131 runs 8 and 9: sealantd refused the credential-file exec, and the launch said only
    // `SealantControlError`.
    const refusal = new SealantControlError({
      operation: "exec",
      code: 9,
      message: "process start failed: /home/dev/.codex is not writable",
    });
    expect(boatLaunchDiagnostic(refusal, "credentials")).toEqual({
      step: "credentials",
      errorClass: "SealantControlError",
      control: { operation: "exec", daemonCode: 9 },
    });
  });

  it("finds the daemon's refusal behind the error a failed step after ready is wrapped in", () => {
    // The credentials step fails as a `LaunchRetainedError`: testing that error's own class found
    // nothing, and the worker's log said nothing, on VM 131 run 10.
    const refusal = new SealantControlError({
      operation: "closeStdin",
      code: 9,
      message: "process not found: proc_1",
    });
    const retained = new LaunchRetainedError(
      { adapter: "boat", resourceId: "bx_1", reference: "run_1" },
      refusal,
    );
    expect(sealantRefusalBehind(retained)).toBe(refusal);
    expect(
      sealantRefusalBehind(new Error("unrelated", { cause: new Error("still unrelated") })),
    ).toBeUndefined();
    expect(sealantRefusalBehind("not an error")).toBeUndefined();
  });
});
