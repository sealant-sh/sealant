/**
 * `POST /v1/workspaces/:id/dotfiles` (docs/connected-accounts-design.md §6g): a person's dotfiles
 * applied as their user. The request is checked before the executor is reached (a service key, never
 * root, a home sealant writes into and nobody else's logins hold, a URL with no credential,
 * something to apply), the daemon must report `dotfiles.user`, the stage script's
 * refusals become stable codes, the archives go over stdin (never into the script or the run's
 * dispatch), and a `dotfiles` run is created with its dispatch naming only the staged directory.
 * Driven against fake repositories, a recording stage channel and a recording wake-up; nothing
 * reaches an executor.
 */
import { beforeAll, describe, expect, it } from "@effect/vitest";
import {
  WorkspaceBadGatewayError,
  WorkspaceBadRequestError,
  WorkspaceForbiddenError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
} from "@sealant/api-contracts";
import type { CreateRunInput, Run, RunRepoService } from "@sealant/db";
import {
  RunRepo,
  RunRepoUnexpectedError,
  WorkspaceCaptureDrainRepo,
  WorkspaceCredentialHomeRepo,
  WorkspaceRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceRuntimeLaunchRepo,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeInstanceRepoService,
  type WorkspaceRuntimeLaunchRepoService,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { makeInMemoryCredentialHomes } from "@sealant/db/testing/credential-homes";
import { fakeService } from "@sealant/db/testing/fake-service";
import { runtimeInstanceRow, workspaceRow } from "@sealant/db/testing/rows";
import { JobQueuePublishError } from "@sealant/jobs";
import type {
  DotfilesStageChannel,
  DotfilesStageResult,
  RunDotfilesApply,
} from "@sealant/workspaces";
import {
  DOTFILES_STAGE_EXIT,
  dotfilesStagePath,
  parseRunExecDispatchPayload,
  SealantRuntime,
  TransportError,
} from "@sealant/workspaces";
import { Effect, Exit, Layer, Result, Tracer } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import type { RequestPrincipal } from "../../services/service-principals.js";

let routes: typeof import("./workspace-dotfiles.js");
let RunExecPublisherService: (typeof import("../../services/control-plane-capabilities/service.js"))["RunExecPublisherService"];
let CurrentPrincipal: (typeof import("../../services/service-principals.js"))["CurrentPrincipal"];

beforeAll(async () => {
  routes = await import("./workspace-dotfiles.js");
  ({ RunExecPublisherService } =
    await import("../../services/control-plane-capabilities/service.js"));
  ({ CurrentPrincipal } = await import("../../services/service-principals.js"));
});

const OWNER = "usr_owner";
const HOME = "/home/m4lice000";
const workspace = workspaceRow({ id: "wks_1", ownerUserId: OWNER, latestRunId: "run_launch" });
const instance = runtimeInstanceRow({
  runId: "run_launch",
  status: "ready",
  adapter: "docker",
  resourceId: "container-1",
  reference: "container-1",
  endpoint: "unix:///run/sealant/run_launch.sock",
});

const runRow = (input: { readonly id: string; readonly harnessId: string }): Run => ({
  id: input.id,
  workspaceId: workspace.id,
  attemptId: null,
  ownerUserId: OWNER,
  harnessId: input.harnessId,
  mode: "one-shot",
  status: "queued",
  prompt: null,
  command: null,
  metadata: null,
  processUser: null,
  exitCode: null,
  exitSignal: null,
  errorMessage: null,
  diff: null,
  changedFiles: null,
  changesReadFailedAt: null,
  recordDeletedAt: null,
  idempotencyKey: null,
  startedAt: null,
  finishedAt: null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
});

const newWorld = (stage: Partial<DotfilesStageResult> | "throw" = {}) => {
  const staged: Array<{ readonly script: string; readonly stdin: string }> = [];
  const cleanups: string[] = [];
  const created: Run[] = [];
  const failedRuns: string[] = [];
  // What each dispatch committed with its run carries for the worker.
  const published: Array<{
    readonly runId: string;
    readonly dotfiles?: RunDotfilesApply;
    readonly trace?: unknown;
  }> = [];
  const wakes: string[] = [];
  let createFails: "fail" | "die" | "interrupt" | undefined;
  let wakeFails = false;
  const channel: DotfilesStageChannel = {
    stage: (_target, script, stdin) =>
      Effect.suspend(() => {
        if (stage === "throw")
          return Effect.fail(
            new TransportError({
              operation: "exec",
              message: "the daemon did not answer",
              cause: undefined,
            }),
          );
        staged.push({ script, stdin });
        return Effect.succeed({ supported: true, exitCode: 0, ...stage });
      }),
    run: (_target, script) =>
      Effect.sync(() => {
        cleanups.push(script);
        return { exitCode: 0 };
      }),
  };
  const homes = makeInMemoryCredentialHomes(() => [instance]);
  const serviceLayer = Layer.mergeAll(
    Layer.succeed(WorkspaceCredentialHomeRepo, homes.service),
    Layer.succeed(WorkspaceCaptureDrainRepo, fakeService({})),
    // The tests' own stage channel stands in for the live one: no daemon is reached.
    Layer.succeed(SealantRuntime, fakeService<SealantRuntime["Service"]>({})),
    Layer.succeed(
      WorkspaceRepo,
      fakeService({
        getWorkspaceById: (id: string) =>
          Effect.succeed(id === workspace.id ? workspace : undefined),
      }),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRuntimeInstanceRepo,
        fakeService<
          WorkspaceRuntimeInstanceRepoService &
            WorkspaceRuntimeLaunchRepoService &
            WorkspaceRuntimeRemainsRepoService
        >({
          getRuntimeInstanceByRunId: (runId: string) =>
            Effect.succeed(runId === instance.runId ? instance : undefined),
        }),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService<WorkspaceRuntimeLaunchRepoService>({})),
      Layer.succeed(
        WorkspaceRuntimeRemainsRepo,
        fakeService<WorkspaceRuntimeRemainsRepoService>({}),
      ),
    ),
    Layer.succeed(
      RunRepo,
      fakeService<RunRepoService>({
        createRun: (input: CreateRunInput) =>
          Effect.suspend(() => {
            if (createFails === "die") return Effect.die(new Error("connection reset"));
            if (createFails === "interrupt") return Effect.interrupt;
            if (createFails === "fail") {
              return Effect.fail(
                new RunRepoUnexpectedError({
                  operation: "createRun",
                  message: "the transaction did not commit",
                  cause: new Error("connection reset"),
                }),
              );
            }
            const row = { ...runRow(input), metadata: input.metadata ?? null };
            created.push(row);
            const dispatch = input.dispatch;
            if (dispatch !== undefined) {
              const message = parseRunExecDispatchPayload(dispatch.kind, dispatch.payload);
              published.push({
                runId: message.runId,
                ...(message.dotfiles === undefined ? {} : { dotfiles: message.dotfiles }),
                ...(dispatch.trace === undefined ? {} : { trace: dispatch.trace }),
              });
            }
            return Effect.succeed(row);
          }),
        markRunFailed: (input: { readonly id: string }) =>
          Effect.sync(() => {
            failedRuns.push(input.id);
            return null;
          }),
      }),
    ),
    Layer.succeed(RunExecPublisherService, {
      wake: ({ runId }) => {
        if (wakeFails)
          return Effect.fail(
            new JobQueuePublishError({
              queue: "test",
              message: "queue down",
              cause: new Error("queue down"),
            }),
          );
        wakes.push(runId);
        return Effect.void;
      },
    }),
  );
  const apply = (
    payload: Partial<Parameters<typeof routes.applyWorkspaceDotfiles>[0]["payload"]>,
    principal: RequestPrincipal = { kind: "service" },
  ) =>
    Effect.result(
      routes
        .applyWorkspaceDotfiles({
          workspaceId: workspace.id,
          payload: {
            ownerUserId: OWNER,
            onBehalfOfUserId: "usr_alice",
            user: "m4lice000",
            home: HOME,
            ...payload,
          },
          stageChannel: channel,
        })
        .pipe(
          Effect.provide(Layer.merge(serviceLayer, testApiEnv())),
          Effect.provideService(CurrentPrincipal, principal),
          // A tracer that exports, as the API has with telemetry on: only an exported span is
          // carried to the job.
          Effect.withTracer(Tracer.make({ span: (options) => new Tracer.NativeSpan(options) })),
        ),
    );
  /** Records `home` as held by `person`, as a credentials put would. */
  const hold = (home: string, person: string) =>
    homes.service.withLockedHome({ runId: instance.runId, home }, () =>
      Effect.succeed({
        result: undefined,
        outcome: {
          kind: "hold" as const,
          onBehalfOfUserId: person,
          generation: "g-1",
        },
      }),
    );
  return {
    apply,
    hold,
    staged,
    cleanups,
    created,
    failedRuns,
    published,
    wakes,
    failCreate: (how: "fail" | "die" | "interrupt" = "fail") => {
      createFails = how;
    },
    failWake: () => {
      wakeFails = true;
    },
  };
};

const succeeded = <A, E>(result: Result.Result<A, E>): A => {
  if (Result.isFailure(result)) throw new Error(`refused: ${JSON.stringify(result.failure)}`);
  return result.success;
};
const failed = <A, E>(result: Result.Result<A, E>): E => {
  if (!Result.isFailure(result)) throw new Error("expected a refusal");
  return result.failure;
};

const ARCHIVE = Buffer.from("a dotfiles archive, secret-ish", "utf8").toString("base64");

describe("applyWorkspaceDotfiles", () => {
  it.effect(
    "stages the archives over stdin, queues a dotfiles run naming only the staged directory",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        const run = succeeded(
          yield* world.apply({
            archives: [{ data: ARCHIVE, manager: "copy" }],
            repository: { url: "https://github.com/acme/dots.git", ref: "main" },
          }),
        );
        expect(run.harnessId).toBe("dotfiles");
        expect(run.status).toBe("queued");
        expect(world.staged).toHaveLength(1);
        const [stage] = world.staged;
        // The bytes go over stdin; the script names the user, the home and the run's staging id only.
        expect(stage?.script).not.toContain(ARCHIVE);
        expect(stage?.script).toContain("user='m4lice000'");
        expect(stage?.script).toContain(`home='${HOME}'`);
        expect(stage?.script).toContain(run.runId);
        expect(stage?.stdin.split("\n")).toContain(ARCHIVE);
        expect(world.published).toEqual([
          {
            runId: run.runId,
            dotfiles: {
              user: "m4lice000",
              home: HOME,
              archiveDir: dotfilesStagePath(run.runId),
              repository: {
                url: "https://github.com/acme/dots.git",
                reference: "main",
                bootstrap: true,
              },
            },
            // The run's execution continues the apply's trace.
            trace: { traceparent: expect.stringMatching(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/) },
          },
        ]);
        // Nothing of an archive reaches the dispatch.
        expect(JSON.stringify(world.published)).not.toContain(ARCHIVE);
        expect(world.cleanups).toEqual([]);
      }),
  );

  it.effect("applies a repository alone with nothing staged", () =>
    Effect.gen(function* () {
      const world = newWorld();
      const run = succeeded(
        yield* world.apply({
          repository: { url: "https://github.com/acme/dots.git", bootstrap: false },
        }),
      );
      expect(world.staged[0]?.stdin).toBe("");
      expect(world.published[0]?.dotfiles).toEqual({
        user: "m4lice000",
        home: HOME,
        repository: { url: "https://github.com/acme/dots.git", bootstrap: false },
      });
      expect(run.runId.startsWith("run_")).toBe(true);
    }),
  );

  it.effect(
    "refuses root, a home under /workspace and an empty apply before reaching the executor",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        for (const payload of [
          { user: "root", archives: [{ data: ARCHIVE }] },
          { user: "0", archives: [{ data: ARCHIVE }] },
          { home: "/workspace/home/m", archives: [{ data: ARCHIVE }] },
          { home: "/home/../root", archives: [{ data: ARCHIVE }] },
          {},
        ]) {
          const refusal = failed(yield* world.apply(payload));
          expect(refusal).toBeInstanceOf(WorkspaceBadRequestError);
        }
        expect(world.staged).toEqual([]);
        expect(world.created).toEqual([]);
      }),
  );

  it.effect("answers dotfiles-user-unsupported when the daemon cannot apply as a user", () =>
    Effect.gen(function* () {
      const world = newWorld({ supported: false, exitCode: undefined });
      const refusal = failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
      expect(refusal).toMatchObject({
        _tag: "WorkspaceConflictError",
        code: "dotfiles-user-unsupported",
      });
      expect(world.created).toEqual([]);
    }),
  );

  it.effect("names the stage script's refusals with stable codes and queues nothing", () =>
    Effect.gen(function* () {
      for (const [exitCode, code] of [
        [DOTFILES_STAGE_EXIT.unknownUser, "user-unknown"],
        [DOTFILES_STAGE_EXIT.rootUser, "user-root"],
        [DOTFILES_STAGE_EXIT.homeMismatch, "home-mismatch"],
        [DOTFILES_STAGE_EXIT.homeUnusable, "home-unusable"],
      ] as const) {
        const world = newWorld({ exitCode });
        const refusal = failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
        expect(refusal).toMatchObject({ _tag: "WorkspaceConflictError", code });
        expect(world.created).toEqual([]);
        expect(world.published).toEqual([]);
      }
    }),
  );

  it.effect("answers a bad gateway when the executor does not confirm the staging", () =>
    Effect.gen(function* () {
      const world = newWorld("throw");
      expect(failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }))).toBeInstanceOf(
        WorkspaceBadGatewayError,
      );
      const odd = newWorld({ exitCode: 1 });
      expect(failed(yield* odd.apply({ archives: [{ data: ARCHIVE }] }))).toBeInstanceOf(
        WorkspaceBadGatewayError,
      );
    }),
  );

  it.effect("names sealantd's reason when the staging ended without an exit code", () =>
    Effect.gen(function* () {
      const world = newWorld({ exitCode: undefined, error: "the process could not be reaped" });
      const refusal = failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
      expect(refusal).toBeInstanceOf(WorkspaceBadGatewayError);
      expect(refusal.message).toBe(
        "The dotfiles staging ended without an exit code (sealantd: the process could not be reaped). Nothing was applied.",
      );
    }),
  );

  it.effect("removes the staged archives when the run and its dispatch are not created", () =>
    Effect.gen(function* () {
      const world = newWorld();
      world.failCreate();
      const refusal = failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
      expect(refusal).toBeInstanceOf(WorkspaceInternalServerError);
      expect(world.created).toEqual([]);
      expect(world.cleanups).toHaveLength(1);
      expect(world.cleanups[0]).toMatch(/^rm -rf -- '/);
    }),
  );

  it.effect.each([
    ["a defect", "die"],
    ["an interruption", "interrupt"],
  ] as const)(
    "removes the staged archives when creating the run ends in %s, not a typed failure",
    ([_end, how]) =>
      Effect.gen(function* () {
        const world = newWorld();
        world.failCreate(how);
        expect(
          Exit.isFailure(yield* Effect.exit(world.apply({ archives: [{ data: ARCHIVE }] }))),
        ).toBe(true);
        expect(world.created).toEqual([]);
        expect(world.cleanups).toHaveLength(1);
        expect(world.cleanups[0]).toMatch(/^rm -rf -- '/);
      }),
  );

  it.effect("answers the queued run when its wake-up is lost: its dispatch committed with it", () =>
    Effect.gen(function* () {
      const world = newWorld();
      world.failWake();
      const run = succeeded(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
      expect(run.status).toBe("queued");
      // The worker's reaper wakes the dispatch again; the archives stay for it.
      expect(world.published).toHaveLength(1);
      expect(world.published[0]?.runId).toBe(run.runId);
      expect(world.wakes).toEqual([]);
      expect(world.cleanups).toEqual([]);
      expect(world.failedRuns).toEqual([]);
    }),
  );

  it.effect("answers another owner's workspace as not found", () =>
    Effect.gen(function* () {
      const world = newWorld();
      const refusal = failed(
        yield* world.apply({ ownerUserId: "usr_someone_else", archives: [{ data: ARCHIVE }] }),
      );
      expect(refusal).toBeInstanceOf(WorkspaceNotFoundError);
    }),
  );

  it.effect(
    "refuses a gateway, user-token or unadmitted principal: only a service key applies a person's dotfiles",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        const principals: readonly RequestPrincipal[] = [
          { kind: "gateway" },
          { kind: "bearer" },
          { kind: "none" },
        ];
        for (const principal of principals) {
          expect(
            failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }, principal)),
          ).toBeInstanceOf(WorkspaceForbiddenError);
        }
        expect(world.staged).toEqual([]);
      }),
  );

  it.effect("refuses a repository URL with a credential in it, before anything is queued", () =>
    Effect.gen(function* () {
      const world = newWorld();
      for (const url of [
        "https://x-access-token:ghp_secret@github.com/acme/dots.git",
        "https://ghp_secret@github.com/acme/dots.git",
      ]) {
        const refusal = failed(yield* world.apply({ repository: { url } }));
        expect(refusal).toBeInstanceOf(WorkspaceBadRequestError);
        expect(JSON.stringify(refusal)).not.toContain("ghp_secret");
      }
      expect(world.staged).toEqual([]);
      expect(world.published).toEqual([]);
    }),
  );

  it.effect(
    "refuses a home whose logins another person holds, and applies into one its own person holds",
    () =>
      Effect.gen(function* () {
        const world = newWorld();
        yield* world.hold(HOME, "usr_bob");
        expect(failed(yield* world.apply({ archives: [{ data: ARCHIVE }] }))).toMatchObject({
          _tag: "WorkspaceConflictError",
          code: "home-held",
        });
        expect(world.staged).toEqual([]);
        const own = newWorld();
        yield* own.hold(HOME, "usr_alice");
        succeeded(yield* own.apply({ archives: [{ data: ARCHIVE }] }));
      }),
  );

  it.effect("records on the run whose dotfiles it applied, as whom, and where", () =>
    Effect.gen(function* () {
      const world = newWorld();
      succeeded(yield* world.apply({ archives: [{ data: ARCHIVE }] }));
      expect(world.created[0]?.metadata).toEqual({
        dotfiles: { onBehalfOfUserId: "usr_alice", user: "m4lice000", home: HOME },
      });
    }),
  );
});
