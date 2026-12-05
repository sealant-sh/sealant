/**
 * The attach socket over a real sealantd: input sent through `@sealant/sdk`'s `Sessions.attach`
 * much faster than the session reads it reaches the session whole and in order. The session holds
 * its stdin unread for two seconds while 2 MiB arrive in 1 KiB frames, so sealantd's input writes
 * wait on a full pipe; past 256 of them in flight on one connection sealantd refuses the rest. One
 * `write()` larger than sealantd's 8 MiB frame limit reaches the session whole too, the
 * connection left standing. Skipped without a sealantd binary (`forward-v2.daemon.fixture.ts`).
 */
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";

import { NodeHttpServer } from "@effect/platform-node";
import {
  SealantConfigLayer,
  SealantConfig,
  Sessions,
  SessionsLayer,
  WebSocketConstructorLayer,
} from "@sealant/sdk/effect";
import { SealantRuntime } from "@sealant/workspaces";
import { Effect, Exit, Layer, Redacted, Scope, Stream } from "effect";
import { FetchHttpClient, HttpRouter } from "effect/http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  hasSealantd,
  LIVE_OWNER,
  liveDaemonServices,
  type LiveSession,
  type LocalDaemon,
  startSealantd,
} from "../workspaces/forward-v2.daemon.fixture.js";
import { session, sessionOutputServices } from "./session-output.fixture.js";

const SERVICE_KEY = "ws-attach-daemon-key";

const { SessionAttachRoute } = await import("./sessions.ws.js");
const { captureUpgradeHeads } = await import("../workspaces/forward-upgrade.js");
const { admitEveryOwner, RequestOwnerAdmission } =
  await import("../../services/service-principals.js");

const FRAME_BYTES = 1024;
const FRAMES = 2048;
const SESSION_ID = "sess_live";

let daemon: LocalDaemon;
let baseUrl: string;
const sessions = new Map<string, LiveSession>();
const scope = Effect.runSync(Scope.make());

beforeAll(async () => {
  if (!hasSealantd) return;
  daemon = await startSealantd();
  // The fakes the route reads, with the session, its workspace and its daemon real.
  const services = Layer.mergeAll(
    sessionOutputServices(
      { session: session(), journal: { firstAvailable: 0n, records: [] } },
      SERVICE_KEY,
    ),
    liveDaemonServices(daemon, sessions),
    Layer.succeed(RequestOwnerAdmission, admitEveryOwner),
  );
  let server: Server | undefined;
  const layer = HttpRouter.serve(SessionAttachRoute.pipe(HttpRouter.provideRequest(services))).pipe(
    Layer.provideMerge(
      NodeHttpServer.layer(() => (server = captureUpgradeHeads(createServer())), { port: 0 }),
    ),
  );
  await Effect.runPromise(Layer.buildWithScope(layer, scope));
  const address = server?.address();
  if (typeof address !== "object" || address === null) throw new Error("expected a TCP address");
  baseUrl = `http://127.0.0.1:${address.port}`;
});

afterAll(async () => {
  await Effect.runPromise(Scope.close(scope, Exit.void));
  daemon?.stop();
});

/** Frame `index`: its number, then filler, so a frame dropped or reordered changes the digest. */
const frame = (index: number): Uint8Array => {
  const bytes = new Uint8Array(FRAME_BYTES).fill(0x2e);
  bytes.set(new TextEncoder().encode(`${String(index).padStart(8, "0")}\n`));
  return bytes;
};

/** A pipe session on the real daemon that prints the SHA-256 of its first `bytes` of stdin. */
const openDigestSession = (bytes: number, delay: string) =>
  Effect.runPromise(
    SealantRuntime.use((runtime) =>
      Effect.flatMap(
        runtime.connect({ kind: "unix-socket", socketPath: daemon.socketPath }),
        (control) =>
          control.openSession({
            shell: "/bin/sh",
            args: ["-c", `sleep ${delay}; head -c ${String(bytes)} | sha256sum`],
            cols: 80,
            rows: 24,
            mode: "pipe",
          }),
      ),
    ).pipe(Effect.provide(liveDaemonServices(daemon)), Effect.scoped),
  );

/** Attaches through the SDK, writes each of `writes`, and reads the session to its end. */
const writeThroughSdk = (writes: ReadonlyArray<Uint8Array>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const attached = yield* Effect.flatMap(Sessions, (sdk) => sdk.attach(SESSION_ID));
      for (const bytes of writes) yield* attached.write(bytes);
      const ended = yield* attached.exit;
      const chunks = yield* Stream.runCollect(attached.output);
      return {
        ended,
        text: chunks.map((chunk) => new TextDecoder().decode(chunk.data)).join(""),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(
        SessionsLayer.layer.pipe(
          Layer.provide([
            SealantConfigLayer.layer({
              baseUrl,
              apiKey: Redacted.make(SERVICE_KEY),
              ownerUserId: LIVE_OWNER,
            }),
            FetchHttpClient.layer,
            WebSocketConstructorLayer,
          ]),
        ),
      ),
      Effect.timeout("30 seconds"),
    ),
  );

describe.skipIf(!hasSealantd)("the session attach socket against sealantd", () => {
  it("hands input sent faster than the session reads to it whole and in order", async () => {
    const total = FRAME_BYTES * FRAMES;
    const opened = await openDigestSession(total, "2");
    sessions.set(SESSION_ID, { status: "running", daemonSessionId: opened.sessionId });
    const frames = Array.from({ length: FRAMES }, (_, index) => frame(index));
    const expected = createHash("sha256");
    for (const bytes of frames) expected.update(bytes);

    const output = await writeThroughSdk(frames);

    expect(output.ended).toMatchObject({ status: "exited", exitCode: 0 });
    expect(output.text.split(" ")[0]).toBe(expected.digest("hex"));
  }, 60_000);

  it("hands one write past sealantd's 8 MiB frame limit to the session whole", async () => {
    const total = 9 * 1024 * 1024;
    const opened = await openDigestSession(total, "0");
    sessions.set(SESSION_ID, { status: "running", daemonSessionId: opened.sessionId });
    // Numbered 1 KiB frames laid end to end: a slice reordered or dropped changes the digest.
    const bytes = new Uint8Array(total);
    for (let index = 0; index < total / FRAME_BYTES; index += 1) {
      bytes.set(frame(index), index * FRAME_BYTES);
    }

    const output = await writeThroughSdk([bytes]);

    expect(output.ended).toMatchObject({ status: "exited", exitCode: 0 });
    expect(output.text.split(" ")[0]).toBe(createHash("sha256").update(bytes).digest("hex"));
  }, 60_000);
});
