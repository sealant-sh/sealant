/**
 * An exec run in its request (`execWorkspaceInRequest`, `POST /v1/workspaces/:id/exec-sync`):
 * after `execWorkspace`'s admission the run is created, claimed and recorded inside the request,
 * never queued, and the settled run comes back with what each command printed. Its checks have
 * their own bound; its budget covers the run: past it no further command is sent and the run
 * fails. Driven against the telemetry package's scripted workspace and typed repositories, and
 * served through the contract's own two endpoints. The API's settings name a service key, through
 * a test `ConfigProvider` (`testApiEnv`).
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "@effect/vitest";
import { WorkspacesGroup } from "@sealant/api-contracts";
import { CredentialCipherLayer } from "@sealant/credentials";
import { WorkspaceCaptureDrainRepo } from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  FAKE_WORKSPACE_ID,
  fakeExecWorld,
  type FakeExecWorldOptions,
  fakeWorkspaceRepos,
  isChangesReading,
} from "@sealant/telemetry/testing";
import { Deferred, Duration, Effect, Layer, Result } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { HttpApi, HttpApiBuilder, HttpApiGroup } from "effect/http-api";

import { testApiEnv } from "../../config/api-env.fixture.js";
import * as ExecutorAnswersLayer from "../../services/executor-answers/layer.js";
import { ExecutorAnswers } from "../../services/executor-answers/service.js";

/** The API's settings: a service key, and no credentials key unless a test adds one. */
const SETTINGS = { SEALANT_SERVICE_KEYS: "svc-test" };

let workspacesModule: typeof import("./workspaces.module.js");

beforeAll(async () => {
  workspacesModule = await import("./workspaces.module.js");
});

const OWNER = "usr_alice";
const KEY = Buffer.alloc(32, 7).toString("base64");
type Bounds = Partial<Record<"admission" | "budget" | "syncBack", Duration.Input>>;

const world = (
  options: FakeExecWorldOptions & { readonly ready?: boolean; readonly answers?: boolean } = {},
) => {
  const exec = fakeExecWorld(options);
  const services = Layer.mergeAll(
    exec.layer,
    Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
    CredentialCipherLayer.layerFromOptions({ key: KEY }),
    fakeWorkspaceRepos(OWNER, {
      ...(options.ready === undefined ? {} : { ready: options.ready }),
      ...(options.answers === undefined ? {} : { answers: options.answers }),
    }),
  );
  // One set of kept answers per world, as one API process has.
  const answers = Layer.succeed(ExecutorAnswers, Effect.runSync(ExecutorAnswersLayer.make));
  const serviceLayer = Layer.mergeAll(services, answers, testApiEnv(SETTINGS));
  const run = (
    args: readonly string[],
    bounds?: Bounds,
    settings: Readonly<Record<string, string>> = SETTINGS,
  ) =>
    Effect.result(
      workspacesModule
        .execWorkspaceInRequest({
          workspaceId: FAKE_WORKSPACE_ID,
          payload: {
            ownerUserId: OWNER,
            commands: args.map((arg) => ({ executable: "check", args: [arg] })),
          },
          ...(bounds === undefined ? {} : { bounds }),
        })
        .pipe(Effect.provide(Layer.mergeAll(services, answers, testApiEnv(settings)))),
    );
  return { ...exec, layer: serviceLayer, run };
};

describe("an exec run in its request", () => {
  it.effect("answers with the settled run, its commands run in order and nothing queued", () =>
    Effect.gen(function* () {
      const w = world();
      const answered = yield* w.run(["3", "0"]);
      if (!Result.isSuccess(answered)) throw new Error("expected the settled run");
      expect(answered.success.run).toMatchObject({ status: "completed", exitCode: 0 });
      const runId = answered.success.run.runId;
      expect(
        w.sent
          .filter((exec) => exec.executionId === runId && !isChangesReading(exec))
          .map((exec) => exec.args),
      ).toEqual([["3"], ["0"]]);
    }),
  );

  // Live: the budget runs out on the wall clock.
  it.live("past its budget sends no further command, and answers with the failed run", () =>
    Effect.gen(function* () {
      const w = world();
      const answered = yield* w.run(["hang", "0"], { budget: "150 millis", syncBack: "50 millis" });
      if (!Result.isSuccess(answered)) throw new Error("expected the settled run");
      const runId = answered.success.run.runId;
      expect(answered.success.run).toMatchObject({
        status: "failed",
        errorMessage: `Run ${runId} ran past its budget: no further command was sent, and one already started may still be running.`,
      });
      expect(w.sent.map((exec) => exec.args)).toEqual([["hang"]]);
    }),
  );

  // Live: the checks' deadline passes on the wall clock.
  it.live(
    "whose checks do not answer in time is refused, naming no run, and nothing is created",
    () =>
      Effect.gen(function* () {
        const w = world({ answers: false });
        const answered = yield* w.run(["0"], { admission: "50 millis" });
        if (!Result.isFailure(answered)) throw new Error("expected a refusal");
        expect(answered.failure).toMatchObject({
          _tag: "WorkspaceBadGatewayError",
          message: `Workspace ${FAKE_WORKSPACE_ID} did not answer the exec's checks in time; nothing was started.`,
        });
        expect(w.steps).toEqual([]);
      }),
  );

  it.effect("without a ready executor is refused before any run exists", () =>
    Effect.gen(function* () {
      const w = world({ ready: false });
      const answered = yield* w.run(["0"]);
      if (!Result.isFailure(answered)) throw new Error("expected a refusal");
      expect(answered.failure).toMatchObject({
        _tag: "WorkspaceConflictError",
        code: "workspace-not-running",
        message: `Workspace ${FAKE_WORKSPACE_ID} has no running executor to exec in.`,
      });
      expect(w.steps).toEqual([]);
    }),
  );

  it.effect("answers each failure of the record with what the caller may do", () =>
    Effect.gen(function* () {
      const failureOf = (options: FakeExecWorldOptions) =>
        Effect.gen(function* () {
          const w = world(options);
          const answered = yield* w.run(["0"]);
          if (!Result.isFailure(answered)) throw new Error("expected a failure");
          return { failure: answered.failure, runId: w.row()?.id ?? "" };
        });
      const notCreated = yield* failureOf({ failCreate: true });
      expect(notCreated.failure).toMatchObject({
        _tag: "WorkspaceInternalServerError",
        message: "The exec run could not be created; nothing ran, so it is safe to ask again.",
      });
      const unsettled = yield* failureOf({ failTerminalWrites: true });
      expect(unsettled.failure).toMatchObject({
        _tag: "WorkspaceInternalServerError",
        message: `Exec run ${unsettled.runId}'s outcome could not be recorded, and its commands may have run; do not run them again.`,
      });
      const unreadable = yield* failureOf({ failRead: true });
      expect(unreadable.failure).toMatchObject({
        _tag: "WorkspaceInternalServerError",
        message: `Exec run ${unreadable.runId} settled but could not be read back; its commands may have run, so read it at GET /v1/runs/${unreadable.runId} rather than running them again.`,
      });
    }),
  );
});

describe("the credential sync-back after an exec in its request", () => {
  it.effect("runs when the credentials key is configured", () =>
    Effect.gen(function* () {
      const w = world();
      const answered = yield* w.run(["0"], undefined, {
        ...SETTINGS,
        SEALANT_CREDENTIALS_KEY: KEY,
      });
      expect(Result.isSuccess(answered)).toBe(true);
      expect(w.steps).toContain("sync-back");
    }),
  );

  it.effect("does not run without the key, though the API always has a cipher", () =>
    Effect.gen(function* () {
      const w = world();
      const answered = yield* w.run(["0"], undefined, SETTINGS);
      expect(Result.isSuccess(answered)).toBe(true);
      expect(w.steps).not.toContain("sync-back");
    }),
  );
});

/** The contract's two exec-sync endpoints, served over `world`'s layer as the API serves them. */
const ExecSyncApi = HttpApi.make("execSync").add(
  HttpApiGroup.make("workspaces")
    .add(WorkspacesGroup.endpoints.execWorkspaceSync)
    .add(WorkspacesGroup.endpoints.execWorkspaceSyncAsUser)
    .prefix("/v1/workspaces"),
);

const disposers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(disposers.splice(0).map((dispose) => dispose()));
});

const served = (w: ReturnType<typeof world>) => {
  const handlers = HttpApiBuilder.group(ExecSyncApi, "workspaces", (handle) =>
    handle
      .handle("execWorkspaceSync", ({ params, payload }) =>
        workspacesModule.execWorkspaceInRequest({ workspaceId: params.workspaceId, payload }),
      )
      .handle("execWorkspaceSyncAsUser", ({ params, payload }) =>
        workspacesModule.execWorkspaceInRequest({
          workspaceId: params.workspaceId,
          payload,
          asUser: true,
        }),
      ),
  );
  const { handler, dispose } = HttpRouter.toWebHandler(
    HttpApiBuilder.layer(ExecSyncApi).pipe(
      Layer.provide(handlers),
      HttpRouter.provideRequest(w.layer),
      Layer.provide(HttpServer.layerServices),
    ),
    { disableLogger: true },
  );
  disposers.push(dispose);
  return async (route: "exec-sync" | "exec-sync-as-user", body: unknown, signal?: AbortSignal) => {
    const response = await handler(
      new Request(`http://localhost/v1/workspaces/${FAKE_WORKSPACE_ID}/${route}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal === undefined ? {} : { signal }),
      }),
    );
    return { status: response.status, body: (await response.json()) as unknown };
  };
};

const commands = (args: readonly string[]) =>
  args.map((arg) => ({ executable: "check", args: [arg] }));

describe("POST /v1/workspaces/:id/exec-sync", () => {
  it("answers in the one request with the settled run and what each command printed", async () => {
    const w = world({ prints: true });
    const answer = await served(w)("exec-sync", {
      ownerUserId: OWNER,
      commands: commands(["2", "0"]),
    });
    expect(answer).toMatchObject({
      status: 200,
      body: {
        run: { status: "completed", exitCode: 0, harnessId: "exec" },
        results: [
          { exitCode: 2, stdout: "2", stderr: "2 on stderr", truncated: false },
          { exitCode: 0, stdout: "0", stderr: "0 on stderr", truncated: false },
        ],
      },
    });
    // Created, claimed and settled here: no queue, no worker, no poll.
    expect(w.steps.slice(0, 3)).toEqual(["create", "claim", "completed"]);
  });

  it("refuses a user on /exec-sync, as /exec does, and runs nothing", async () => {
    const w = world();
    const answer = await served(w)("exec-sync", {
      ownerUserId: OWNER,
      commands: commands(["0"]),
      user: "mend-40001",
    });
    expect(answer).toMatchObject({
      status: 409,
      body: { _tag: "WorkspaceConflictError", code: "user-unsupported" },
    });
    expect(w.steps).toEqual([]);
  });

  it("refuses a user out of range on /exec-sync-as-user before anything runs", async () => {
    const w = world();
    const answer = await served(w)("exec-sync-as-user", {
      ownerUserId: OWNER,
      commands: commands(["0"]),
      user: "root",
    });
    expect(answer).toMatchObject({
      status: 409,
      body: { _tag: "WorkspaceConflictError", code: "user-unsupported" },
    });
    expect(w.steps).toEqual([]);
  });

  it("answers 404 to another owner, and runs nothing", async () => {
    const w = world();
    const answer = await served(w)("exec-sync", {
      ownerUserId: "usr_mallory",
      commands: commands(["0"]),
    });
    expect(answer).toMatchObject({ status: 404, body: { _tag: "WorkspaceNotFoundError" } });
    expect(w.steps).toEqual([]);
  });

  it.effect("fails the run when its client goes away, and sends no further command", () =>
    Effect.gen(function* () {
      const w = world();
      const client = new AbortController();
      const answered = served(w)(
        "exec-sync",
        { ownerUserId: OWNER, commands: commands(["hang", "0"]) },
        client.signal,
      ).catch(() => "abandoned");
      yield* Deferred.await(w.hanging);
      client.abort();
      yield* Effect.promise(() => answered);
      yield* Effect.promise(() => vi.waitFor(() => expect(w.row()?.status).toBe("failed")));
      const runId = w.row()?.id ?? "";
      expect(w.row()?.errorMessage).toBe(
        `Run ${runId} was interrupted before it completed: no further command was sent, and one already started may still be running.`,
      );
      expect(w.sent.filter((exec) => !isChangesReading(exec)).map((exec) => exec.args)).toEqual([
        ["hang"],
      ]);
    }),
  );

  it("answers 409 when no executor is ready, before any run exists", async () => {
    const w = world({ ready: false });
    const answer = await served(w)("exec-sync", { ownerUserId: OWNER, commands: commands(["0"]) });
    expect(answer).toMatchObject({
      status: 409,
      body: { _tag: "WorkspaceConflictError", code: "workspace-not-running" },
    });
    expect(w.steps).toEqual([]);
  });
});
