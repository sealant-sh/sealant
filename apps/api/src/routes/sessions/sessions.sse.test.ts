/**
 * The session output stream ends with an explicit `end` frame when, and only when, the session has
 * settled. A body that stops without one means the stream was cut and the client reconnects, so a
 * failed read must not send `end`. The service key is set before the dynamic import because
 * runtime-env parses process.env at module load.
 */
import {
  RunRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { sessionRow } from "@sealant/db/testing/rows";
import { TelemetryQuery } from "@sealant/telemetry";
import { Effect, Layer } from "effect";
import { HttpRouter } from "effect/http";
import { afterEach, describe, expect, it } from "vitest";

const SERVICE_KEY = "sse-end-frame-service-key";
process.env["SEALANT_SERVICE_KEYS"] = SERVICE_KEY;

const OWNER = "usr_1";
const { SessionOutputStreamRoute } = await import("./sessions.sse.js");

const served = (scrollbackChunks: TelemetryQuery["Service"]["scrollbackChunks"]) => {
  const dependencies = Layer.mergeAll(
    Layer.succeed(
      WorkspaceSessionRepo,
      fakeService({
        getSessionById: (id: string) =>
          Effect.succeed(
            sessionRow({
              id,
              workspaceId: "wks_1",
              runId: "run_1",
              ownerUserId: OWNER,
              status: "exited",
              exitCode: 3,
              daemonSessionId: "dsess_1",
            }),
          ),
      }),
    ),
    Layer.succeed(RunRepo, fakeService({})),
    Layer.succeed(WorkspaceRepo, fakeService({})),
    Layer.succeed(WorkspaceRuntimeInstanceRepo, fakeService({})),
    Layer.succeed(TelemetryQuery, fakeService({ scrollbackChunks })),
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- drops the route's Request<"Error", …> markers, which HttpRouter.serve answers (as index.ts does).
  const routes = SessionOutputStreamRoute.pipe(
    HttpRouter.provideRequest(dependencies),
  ) as Layer.Layer<never, never, HttpRouter.HttpRouter>;
  const { handler, dispose } = HttpRouter.toWebHandler(routes);
  disposers.push(dispose);
  return async () => {
    const response = await handler(
      new Request(`http://localhost/v1/sessions/sess_1/output/stream?from=0&ownerUserId=${OWNER}`, {
        headers: { authorization: `Bearer ${SERVICE_KEY}` },
      }),
    );
    return { status: response.status, body: await response.text() };
  };
};

let disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.map((dispose) => dispose()));
  disposers = [];
});

describe("the session output stream", () => {
  it("sends the recorded output, then an end frame carrying how the session settled", async () => {
    const chunk = {
      sequence: 7n,
      stream: 1,
      streamOffset: 0n,
      bytes: new TextEncoder().encode("hi"),
      missing: false,
    };
    const pages = [[chunk], []];
    const read = served(() => Effect.succeed(pages.shift() ?? []));

    const { status, body } = await read();

    expect(status).toBe(200);
    expect(body).toBe(
      'event: output\nid: 7\ndata: aGk=\n\nevent: end\ndata: {"status":"exited","exitCode":3}\n\n',
    );
  });

  it("sends no end frame when it fails to read the record, so the client reconnects", async () => {
    const read = served(() => Effect.die(new Error("database gone")));

    const { status, body } = await read();

    expect(status).toBe(200);
    expect(body).not.toContain("event: end");
  });
});
