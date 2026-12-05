/**
 * The session output stream. With `fromSequence` it serves the daemon's output journal directly,
 * reads the run's record only for what the journal has rotated out, and hands over between the two
 * with no gap and no repeat. With `from` it serves the record, read when the journal shows new
 * output. Either ends with an explicit `end` frame when, and only when, the session has settled: a
 * body that stops without one means the stream was cut and the client reconnects. A stream held
 * open on a user access token ends with an `error` frame when the token is revoked or expires, and
 * a stream on another token goes on to its `end`. The service key
 * is the API's setting, given through a test `ConfigProvider`.
 */
import { afterEach, describe, expect, it } from "@effect/vitest";
import { ControlPlaneEventBusLayer, ControlPlaneEventBusTest } from "@sealant/db";
import type { SealantSessionOutput } from "@sealant/workspaces";
import { Cause, Context, Effect, Exit, Layer, Logger, Queue, Scope } from "effect";
import { HttpRouter } from "effect/http";

import {
  daemonCalls,
  OWNER,
  session,
  sessionOutputServices,
  SESSION_ID,
  tokenStore,
  type FakeRecord,
  type RecordReads,
  type Served,
} from "./session-output.fixture.js";

const SERVICE_KEY = "sse-end-frame-service-key";

const { SessionOutputStreamRoute } = await import("./sessions.sse.js");
const { admitEveryOwner, RequestOwnerAdmission } =
  await import("../../services/service-principals.js");

let disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.map((dispose) => dispose()));
  disposers = [];
});

const read = async (
  served: Served,
  query: string,
  secret: string = SERVICE_KEY,
  logger: Layer.Layer<never> = Layer.empty,
) => {
  // Served without the authentication gate, so nothing installs an owner admission: admit all.
  const routes = SessionOutputStreamRoute.pipe(
    HttpRouter.provideRequest(
      Layer.merge(
        sessionOutputServices(served, SERVICE_KEY),
        Layer.succeed(RequestOwnerAdmission, admitEveryOwner),
      ),
    ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(Layer.merge(routes, logger));
  disposers.push(dispose);
  const response = await handler(
    new Request(
      `http://localhost/v1/sessions/${SESSION_ID}/output/stream?${query}&ownerUserId=${OWNER}`,
      { headers: { authorization: `Bearer ${secret}` } },
    ),
  );
  return { status: response.status, body: await response.text() };
};

const output = (id: number, text: string) =>
  `event: output\nid: ${id}\ndata: ${Buffer.from(text).toString("base64")}\n\n`;
const end = (ended: object) => `event: end\ndata: ${JSON.stringify(ended)}\n\n`;
const skipped = (from: number, to: number) =>
  `event: skipped\ndata: ${JSON.stringify({ from: String(from), to: String(to) })}\n\n`;

describe("the session output stream from a journal sequence", () => {
  it("serves the daemon's journal and its end, reading nothing from the record", async () => {
    const reads: RecordReads = { count: 0 };
    const { status, body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 0n, records: ["a", "b"], exit: { exitCode: 0 } },
        calls: daemonCalls(),
        reads,
      },
      "fromSequence=1",
    );

    expect(status).toBe(200);
    expect(body).toBe(output(1, "b") + end({ status: "exited", exitCode: 0 }));
    expect(reads.count).toBe(0);
  });

  it("reads what the journal rotated out from the record, then hands over at its first record", async () => {
    // Journal records 0-3 were recorded as telemetry sequences 10-13; the journal keeps 2 and 3.
    const record: FakeRecord = {
      chunks: [
        { sequence: 10n, text: "a" },
        { sequence: 11n, text: "b" },
        { sequence: 12n, text: "c" },
        { sequence: 13n, text: "d" },
      ],
    };
    const { body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 2n, records: ["c", "d"], exit: { signal: 9 } },
        record: () => record,
      },
      "fromSequence=1",
    );

    expect(body).toBe(
      output(1, "b") + output(2, "c") + output(3, "d") + end({ status: "exited", exitSignal: 9 }),
    );
  });

  it("names what is gone when the record lost events, then resumes at the journal's first record", async () => {
    const { body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 2n, records: ["c"], exit: { exitCode: 0 } },
        record: () => ({ chunks: [{ sequence: 10n, text: "a" }], missingEvents: true }),
      },
      "fromSequence=0",
    );

    expect(body).toBe(skipped(0, 2) + output(2, "c") + end({ status: "exited", exitCode: 0 }));
  });

  it("keeps each recorded chunk's journal sequence across a record that lost one, naming the gap", async () => {
    // Journal records 0-3 were recorded with their journal sequences, but the event carrying
    // record 1 never reached the record; the journal keeps 4 on.
    const record: FakeRecord = {
      chunks: [
        { sequence: 10n, text: "a", journal: 0n },
        { sequence: 12n, text: "c", journal: 2n },
        { sequence: 13n, text: "d", journal: 3n },
      ],
      missingEvents: true,
    };
    const { body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 4n, records: ["e"], exit: { exitCode: 0 } },
        record: () => record,
      },
      "fromSequence=0",
    );

    expect(body).toBe(
      output(0, "a") +
        skipped(1, 2) +
        output(2, "c") +
        output(3, "d") +
        output(4, "e") +
        end({ status: "exited", exitCode: 0 }),
    );
  });

  it("names a recorded chunk whose bytes the run's budget withheld, not empty output", async () => {
    const record: FakeRecord = {
      chunks: [
        { sequence: 10n, text: "a", journal: 0n },
        { sequence: 11n, text: "", journal: 1n, missing: true },
      ],
    };
    const { body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 2n, records: ["c"], exit: { exitCode: 0 } },
        record: () => record,
      },
      "fromSequence=0",
    );

    expect(body).toBe(
      output(0, "a") + skipped(1, 2) + output(2, "c") + end({ status: "exited", exitCode: 0 }),
    );
  });

  it.live(
    "names output the journal rotated away while the stream read behind it, keeping each id",
    () =>
      Effect.gen(function* () {
        const live = Effect.runSync(Queue.unbounded<SealantSessionOutput>());
        Effect.runSync(
          Queue.offerAll(live, [
            { kind: "skipped", from: 1n, to: 5n },
            { kind: "output", sequence: 5n, data: new TextEncoder().encode("f") },
            { kind: "exited", exitCode: 0 },
          ]),
        );
        const { body } = yield* Effect.promise(() =>
          read(
            {
              session: session(),
              journal: { firstAvailable: 0n, records: ["a"], live },
            },
            "fromSequence=0",
          ),
        );

        expect(body).toBe(
          output(0, "a") + skipped(1, 5) + output(5, "f") + end({ status: "exited", exitCode: 0 }),
        );
      }),
  );

  it("replays a settled session from its record once the daemon is gone, then ends", async () => {
    const { body } = await read(
      {
        session: session({ status: "exited", exitCode: 3 }),
        record: () => ({
          chunks: [
            { sequence: 7n, text: "hi" },
            { sequence: 9n, text: "there" },
          ],
        }),
      },
      "fromSequence=0",
    );

    expect(body).toBe(
      output(0, "hi") + output(1, "there") + end({ status: "exited", exitCode: 3 }),
    );
  });

  it("sends no end frame for a running session nothing can read, so the client reconnects", async () => {
    const { body } = await read({ session: session() }, "fromSequence=0");

    expect(body).not.toContain("event: end");
  });
});

describe("the session output stream from a telemetry sequence", () => {
  it("sends the recorded output, then an end frame carrying how the session settled", async () => {
    const { status, body } = await read(
      {
        session: session({ status: "exited", exitCode: 3 }),
        record: () => ({ chunks: [{ sequence: 7n, text: "hi" }] }),
      },
      "from=0",
    );

    expect(status).toBe(200);
    expect(body).toBe(output(7, "hi") + end({ status: "exited", exitCode: 3 }));
  });

  it("waits for the record to catch up with the journal before it ends", async () => {
    // The journal holds two records; the record shows the second only on a later read, as an
    // ingester that has not committed it yet would.
    const chunks = [{ sequence: 10n, text: "a" }];
    let reads = 0;
    const { body } = await read(
      {
        session: session(),
        journal: { firstAvailable: 0n, records: ["a", "b"], exit: { exitCode: 0 } },
        record: () => {
          reads += 1;
          if (reads === 4) chunks.push({ sequence: 11n, text: "b" });
          return { chunks };
        },
      },
      "from=0",
    );

    expect(body).toBe(output(10, "a") + output(11, "b") + end({ status: "exited", exitCode: 0 }));
  });

  it("sends no end frame when it fails to read the record, so the client reconnects", async () => {
    const { status, body } = await read(
      { session: session({ status: "exited" }), record: () => ({ chunks: [], unreadable: true }) },
      "from=0",
    );

    expect(status).toBe(200);
    expect(body).not.toContain("event: end");
  });

  it("logs why it was cut, since the client hears only that it was", async () => {
    const warnings: Array<{ readonly message: string; readonly cause: string }> = [];
    const recorder = Logger.make(({ logLevel, message, cause }) => {
      if (logLevel !== "Warn") return;
      const [text] = Array.isArray(message) ? message : [message];
      warnings.push({ message: String(text), cause: Cause.pretty(cause) });
    });
    await read(
      { session: session({ status: "exited" }), record: () => ({ chunks: [], unreadable: true }) },
      "from=0",
      SERVICE_KEY,
      Logger.layer([recorder]),
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]?.message).toBe("session output stream was cut");
    expect(warnings[0]?.cause).toContain("database gone");
  });
});

/** Output the daemon sends live, after its journal's records. */
const live = () => Effect.runSync(Queue.unbounded<SealantSessionOutput>());

describe("a session output stream held open on a user access token", () => {
  const A = "slt_token_a";
  const B = "slt_token_b";

  const memoryBus = () =>
    Effect.gen(function* () {
      const scope = Effect.runSync(Scope.make());
      const context = yield* Layer.buildWithScope(ControlPlaneEventBusLayer.layerMemory, scope);
      disposers.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
      return { context, control: Context.get(context, ControlPlaneEventBusTest) };
    });
  const revoked = `event: error\ndata: ${JSON.stringify({ message: "The access token was revoked." })}\n\n`;

  it.live(
    "ends with an error frame on the token's revocation, and a stream on another token does not",
    () =>
      Effect.gen(function* () {
        const { context, control } = yield* memoryBus();
        const tokens = tokenStore([
          [A, "tok_a", ["session:read"]],
          [B, "tok_b", ["session:read"]],
        ]);
        const queue = live();
        const served: Served = {
          session: session(),
          journal: { firstAvailable: 0n, records: ["a"], live: queue },
          tokens,
          bus: context,
        };
        const onA = read(served, "fromSequence=0", A);
        const onB = read(served, "fromSequence=0", B);
        while ((yield* control.subscribers) < 2) {
          yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 5)));
        }

        const token = tokens.get(A);
        if (token === undefined) throw new Error("no token A");
        tokens.set(A, { ...token, revokedAt: new Date() });
        yield* control.publish({
          type: "access_token.revoked",
          tokenId: "tok_a",
          ownerUserId: OWNER,
          updatedAt: new Date().toISOString(),
        });
        expect((yield* Effect.promise(() => onA)).body).toBe(output(0, "a") + revoked);
        expect(yield* control.subscribers).toBe(1);

        // B's stream still runs: it serves the rest of the session and its end.
        Effect.runSync(
          Queue.offer(queue, { kind: "output", sequence: 1n, data: Buffer.from("b") }),
        );
        Effect.runSync(Queue.offer(queue, { kind: "exited", exitCode: 0 }));
        expect((yield* Effect.promise(() => onB)).body).toBe(
          output(0, "a") + output(1, "b") + end({ status: "exited", exitCode: 0 }),
        );
      }),
  );

  it("ends at the standing recheck when the revocation event was lost", async () => {
    const tokens = tokenStore([[A, "tok_a", ["session:read"]]]);
    const served: Served = {
      session: session(),
      journal: { firstAvailable: 0n, records: ["a"], live: live() },
      tokens,
      recheckEvery: "50 millis",
    };
    const onA = read(served, "fromSequence=0", A);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const token = tokens.get(A);
    if (token === undefined) throw new Error("no token A");
    tokens.set(A, { ...token, revokedAt: new Date() });

    expect((await onA).body).toBe(output(0, "a") + revoked);
  });

  it("ends with an error frame when the token expires", async () => {
    const served: Served = {
      session: session(),
      journal: { firstAvailable: 0n, records: ["a"], live: live() },
      tokens: tokenStore([[A, "tok_a", ["session:read"], new Date(Date.now() + 300)]]),
    };

    expect((await read(served, "fromSequence=0", A)).body).toBe(
      output(0, "a") +
        `event: error\ndata: ${JSON.stringify({ message: "The access token has expired." })}\n\n`,
    );
  });
});
