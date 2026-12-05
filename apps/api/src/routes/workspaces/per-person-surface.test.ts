/**
 * Mend ADR 0016's surface on create, exec and sessions: a `credentialsHome` follows the home rules;
 * a process asked to run as a Linux user runs as them only for a person in Mend's range on an
 * executor whose sealantd reports `exec.user`, is refused (`user-unsupported`, worded by reason)
 * before anything starts otherwise, and is recorded on its run; the control plane reports its
 * features; and an image's per-person capability is readable before create. The API's settings
 * name a service key, through a test `ConfigProvider` (`testApiServices`).
 */
import {
  ControlPlaneEventBusLayer,
  DatabaseTransaction,
  AccessTokenRepo,
  ConnectedAccountRepo,
  RunRepo,
  WorkspaceRuntimeInstanceRepo,
  WorkspaceSessionRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRepo,
  type ConnectedAccountRepoService,
  type CreateRunInput,
  type Run,
  type RunRepoService,
  type WorkspaceAttemptRepoService,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobRepoService,
  type WorkspaceRepoService,
  type WorkspaceRuntimeInstance,
  type WorkspaceRuntimeInstanceRepoService,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  attemptRow,
  buildJobRow,
  runRow,
  runtimeInstanceRow,
  sessionRow,
  workspaceRow,
} from "@sealant/db/testing/rows";
import { TelemetryQuery } from "@sealant/telemetry";
import { capabilitiesReport } from "@sealant/telemetry/testing";
import {
  nativePublicationSchema,
  newWorkspaceSchema,
  type WorkspaceImageProbe,
} from "@sealant/validators";
import {
  BoatImageInspection,
  loadMicrovmContextFiles,
  planMicrovmWorkspaceImage,
  planWorkspaceImageBuild,
  processImagePlatform,
  DaemonConnectionsLayer,
  SealantRuntime,
  type ProcessUserChannel,
  type ProcessUserCheck,
  type SealantSession,
  TransportError,
} from "@sealant/workspaces";
import { Effect, Layer, Result, Stream } from "effect";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";

import { testApiEnv, testApiServices } from "../../config/api-env.fixture.js";

let workspacesModule: typeof import("./workspaces.module.js");
let sessionsModule: typeof import("../sessions/sessions.module.js");
let capabilities: typeof import("../../services/control-plane-capabilities/service.js");
let processUser: typeof import("../process-user.js");
let systemModule: typeof import("../system/system.module.js");

beforeAll(async () => {
  workspacesModule = await import("./workspaces.module.js");
  sessionsModule = await import("../sessions/sessions.module.js");
  capabilities = await import("../../services/control-plane-capabilities/service.js");
  processUser = await import("../process-user.js");
  systemModule = await import("../system/system.module.js");
});

const OWNER = "usr_alice";
const workspace = workspaceRow({ id: "wks_1", ownerUserId: OWNER, latestRunId: "run_1" });

const spec = {
  sources: { workspace: { url: "https://github.com/example/repo.git" } },
  harness: { id: "opencode" },
};

const failureOf = <A, E>(result: Result.Result<A, E>): E => {
  if (!Result.isFailure(result)) throw new Error("expected a refusal");
  return result.failure;
};

describe("credentialsHome at create", () => {
  it("takes a home outside /workspace and refuses anything else", async () => {
    const parse = (credentialsHome: unknown) =>
      Effect.runPromise(
        Effect.result(
          workspacesModule
            .parseWorkspaceSpec({ ...spec, runtime: { credentialsHome } })
            .pipe(Effect.provide(testApiEnv())),
        ),
      );
    const taken = await parse({ path: "/home/m4lice000", uid: 40001, gid: 40000 });
    expect(Result.isSuccess(taken)).toBe(true);
    for (const path of ["/workspace/harness-home", "home/x", "/home/../root"]) {
      expect(failureOf(await parse({ path, uid: 40001, gid: 40000 }))).toMatchObject({
        _tag: "WorkspaceBadRequestError",
      });
    }
    expect(failureOf(await parse({ path: "/home/x", uid: -1, gid: 40000 }))).toMatchObject({
      _tag: "WorkspaceBadRequestError",
    });
    // Not on a runtime that writes logins at $HOME only.
    const onCloudflare = await Effect.runPromise(
      Effect.result(
        workspacesModule
          .parseWorkspaceSpec({
            ...spec,
            target: { runtime: { family: "cloudflare" } },
            runtime: { credentialsHome: { path: "/home/m4lice000", uid: 40001, gid: 40000 } },
          })
          .pipe(Effect.provide(testApiEnv())),
      ),
    );
    expect(failureOf(onCloudflare)).toMatchObject({ _tag: "WorkspaceBadRequestError" });
  });
});

const captureSource = (extra: Record<string, unknown> = {}) => ({
  kind: "capture",
  endpoint: "https://mend.example.com/session/s1",
  worktreeId: "wt_1",
  ...extra,
});

const parseSpec = (input: unknown) =>
  Effect.runPromise(
    Effect.result(workspacesModule.parseWorkspaceSpec(input).pipe(Effect.provide(testApiEnv()))),
  );

describe("a capture source's owner map at create", () => {
  const ownerMap = { gid: 40000, worktreeUid: 40012, people: [{ id: "acct_a", uid: 40012 }] };

  it("takes a valid map, and answers 400 with the reason for a bad one", async () => {
    expect(
      Result.isSuccess(
        await parseSpec({ ...spec, sources: { workspace: captureSource({ ownerMap }) } }),
      ),
    ).toBe(true);
    for (const [bad, reason] of [
      [{ ...ownerMap, gid: 0 }, /gid must be 40000/],
      [{ ...ownerMap, people: [{ id: "acct_a", uid: 0 }] }, /uid 0/],
      [
        {
          ...ownerMap,
          people: [
            { id: "acct_a", uid: 40012 },
            { id: "acct_b", uid: 40012 },
          ],
        },
        /the same uid/,
      ],
    ] as const) {
      const refused = failureOf(
        await parseSpec({ ...spec, sources: { workspace: captureSource({ ownerMap: bad }) } }),
      );
      expect(refused).toMatchObject({ _tag: "WorkspaceBadRequestError" });
      expect(refused.message).toMatch(reason);
    }
  });

  it("is taken on Kubernetes", async () => {
    for (const family of ["k8s", "k3s"]) {
      const taken = await parseSpec({
        ...spec,
        sources: { workspace: captureSource({ ownerMap }) },
        target: { runtime: { family } },
      });
      expect(Result.isSuccess(taken)).toBe(true);
    }
  });

  it("is refused on Cloudflare, and never through runtime.env", async () => {
    const onCloudflare = failureOf(
      await parseSpec({
        ...spec,
        sources: { workspace: captureSource({ ownerMap }) },
        target: { runtime: { family: "cloudflare" } },
      }),
    );
    expect(onCloudflare).toMatchObject({ _tag: "WorkspaceBadRequestError" });
    const smuggled = failureOf(
      await parseSpec({
        ...spec,
        sources: { workspace: captureSource() },
        runtime: { env: { SEALANT_CAPTURE_OWNER_MAP: '{"gid":40000,"worktree":40001}' } },
      }),
    );
    expect(smuggled).toMatchObject({ _tag: "WorkspaceBadRequestError" });
    expect(smuggled.message).toContain("SEALANT_CAPTURE_OWNER_MAP");
    // The review's payload: the name and an `=` inside the key, which Docker would split.
    const split = failureOf(
      await parseSpec({
        ...spec,
        sources: { workspace: captureSource({ ownerMap }) },
        runtime: {
          env: {
            'SEALANT_CAPTURE_OWNER_MAP={"gid":40000,"worktree":1000,"people":{"x': '":1000}}',
          },
        },
      }),
    );
    expect(split).toMatchObject({ _tag: "WorkspaceBadRequestError" });
    expect(split.message).toMatch(/runtime\.env names must match/);
    // Every other caller lane already refuses the platform prefix.
    const throughUserEnv = failureOf(
      await parseSpec({
        ...spec,
        runtime: { userEnv: { SEALANT_CAPTURE_OWNER_MAP: "{}" } },
      }),
    );
    expect(throughUserEnv.message).toMatch(/reserved/);
  });
});

describe("a process as a Linux user", () => {
  const instance = runtimeInstanceRow({
    runId: "run_1",
    status: "ready",
    adapter: "docker",
    resourceId: "container-1",
    reference: "container-1",
    endpoint: null,
  });

  const execRunRow = (input: { id: string; processUser?: string }): Run =>
    runRow({
      id: input.id,
      workspaceId: workspace.id,
      ownerUserId: OWNER,
      harnessId: "exec",
      processUser: input.processUser ?? null,
    });

  /** A world with a ready executor, a channel that answers `answer`, and what was asked of it. */
  const world = (
    answer: ProcessUserCheck | "fails",
    options: {
      readonly adapter?: WorkspaceRuntimeInstance["adapter"];
      readonly ready?: boolean;
      /** The queue refuses every wake-up. */
      readonly wakeFails?: boolean;
    } = {},
  ) => {
    const checked: string[] = [];
    const wakes: string[] = [];
    const created: Array<{ processUser?: string }> = [];
    const published: Array<{ user?: string; checkedExecutorRunId?: string }> = [];
    const opened: unknown[] = [];
    const channel: ProcessUserChannel = {
      check: (_target, user) => {
        checked.push(user);
        return answer === "fails"
          ? Effect.fail(
              new TransportError({ operation: "exec", message: "bridge closed", cause: undefined }),
            )
          : Effect.succeed(answer);
      },
    };
    const layer = Layer.mergeAll(
      testApiServices({ SEALANT_SERVICE_KEYS: "svc-test" }),
      Layer.succeed(
        WorkspaceRepo,
        fakeService<WorkspaceRepoService>({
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
            getRuntimeInstanceByRunId: () =>
              Effect.succeed(
                options.ready === false
                  ? undefined
                  : { ...instance, adapter: options.adapter ?? instance.adapter },
              ),
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeLaunchRepo,
          fakeService<WorkspaceRuntimeLaunchRepoService>({}),
        ),
        Layer.succeed(
          WorkspaceRuntimeRemainsRepo,
          fakeService<WorkspaceRuntimeRemainsRepoService>({}),
        ),
      ),
      Layer.succeed(
        RunRepo,
        fakeService<RunRepoService>({
          createRun: (input: CreateRunInput) => {
            created.push(input.processUser === undefined ? {} : { processUser: input.processUser });
            // What the worker executes commits with the run, as its dispatch.
            const payload: { user?: string; checkedExecutorRunId?: string } | undefined =
              input.dispatch?.payload;
            if (payload !== undefined) {
              published.push(
                payload.user === undefined
                  ? {}
                  : {
                      user: payload.user,
                      checkedExecutorRunId: payload.checkedExecutorRunId ?? "",
                    },
              );
            }
            return Effect.succeed(execRunRow(input));
          },
        }),
      ),
      Layer.succeed(capabilities.RunExecPublisherService, {
        wake: ({ runId }) => {
          if (options.wakeFails === true) return Promise.reject(new Error("queue down"));
          wakes.push(runId);
          return Promise.resolve();
        },
      }),
      Layer.mergeAll(
        Layer.succeed(ConnectedAccountRepo, fakeService<ConnectedAccountRepoService>({})),
        Layer.succeed(ConnectedAccountSyncRepo, fakeService<ConnectedAccountSyncRepoService>({})),
        Layer.succeed(
          ConnectedAccountBindingRepo,
          fakeService<ConnectedAccountBindingRepoService>({}),
        ),
      ),
      Layer.succeed(AccessTokenRepo, fakeService({})),
      DaemonConnectionsLayer.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(
            SealantRuntime,
            fakeService({
              connect: () => Effect.die("only the channel reaches the daemon here"),
            }),
          ),
        ),
      ),
      Layer.succeed(TelemetryQuery, fakeService({})),
      ControlPlaneEventBusLayer.layerMemory,
      Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
      Layer.succeed(
        WorkspaceAttemptRepo,
        fakeService({
          getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
        }),
      ),
      Layer.succeed(
        WorkspaceSessionRepo,
        fakeService({
          createSession: (input: unknown) => {
            opened.push(input);
            return Effect.die("stop once the session row is made");
          },
        }),
      ),
    );
    const exec = (user: string | undefined, asUser = true) =>
      Effect.runPromise(
        Effect.result(
          workspacesModule
            .execWorkspace({
              workspaceId: workspace.id,
              payload: {
                ownerUserId: OWNER,
                ...(user === undefined ? {} : { user }),
                commands: [{ executable: "id", args: [] }],
              },
              processUserChannel: channel,
              asUser,
            })
            .pipe(Effect.provide(layer)),
        ),
      );
    const session = (user: string, asUser = true) =>
      Effect.runPromiseExit(
        sessionsModule
          .createSession({
            headers: { authorization: "Bearer svc-test" },
            payload: { workspaceId: workspace.id, ownerUserId: OWNER, argv: ["bash"], user },
            processUserChannel: channel,
            asUser,
          })
          .pipe(Effect.provide(layer)),
      );
    return { exec, session, checked, created, published, opened, wakes };
  };

  const allowed: ProcessUserCheck = { supported: true, exitCode: 0 };
  const noCapability: ProcessUserCheck = { supported: false, exitCode: undefined };

  beforeEach(() => processUser.forgetProcessUserAnswers());

  it("refuses root and a uid outside the range before the executor is asked", async () => {
    for (const user of ["root", "0", "1000", "50000"]) {
      const w = world(allowed);
      const refused = failureOf(await w.exec(user));
      expect(refused).toMatchObject({ _tag: "WorkspaceConflictError", code: "user-unsupported" });
      expect(refused.message).toContain(`User '${user}' is not in range`);
      expect(w.checked).toEqual([]);
      expect(w.created).toEqual([]);
    }
  });

  it("refuses an exec where the workspace's sealantd does not report exec.user", async () => {
    const w = world(noCapability);
    const refused = failureOf(await w.exec("m4lice000"));
    expect(refused).toMatchObject({ _tag: "WorkspaceConflictError", code: "user-unsupported" });
    expect(refused.message).toBe(
      "Workspace wks_1's sealantd doesn't run processes as another user (its sealantd does not report exec.user), so nothing was started as 'm4lice000'.",
    );
    expect(w.created).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it("refuses, by reason, a user the executor finds out of range or missing", async () => {
    const cases = [
      [95, "User 'm4lice000' is not in range (its uid is outside 40001–49999)"],
      [96, "User 'm4lice000' is not in range (its primary group is not mend (40000))"],
      [90, "User 'm4lice000' is not in workspace wks_1"],
    ] as const;
    for (const [exitCode, words] of cases) {
      const w = world({ supported: true, exitCode });
      const refused = failureOf(await w.exec("m4lice000"));
      expect(refused).toMatchObject({ _tag: "WorkspaceConflictError", code: "user-unsupported" });
      expect(refused.message).toContain(words);
      expect(w.created).toEqual([]);
    }
  });

  it("refuses on Cloudflare, and answers 409 workspace-not-running with no executor", async () => {
    const cloudflare = world(allowed, { adapter: "cloudflare" });
    const refused = failureOf(await cloudflare.exec("m4lice000"));
    expect(refused).toMatchObject({ code: "user-unsupported" });
    expect(refused.message).toContain("doesn't run processes as another user");
    expect(cloudflare.checked).toEqual([]);

    const stopped = world(allowed, { ready: false });
    expect(failureOf(await stopped.exec("m4lice000"))).toMatchObject({
      _tag: "WorkspaceConflictError",
      code: "workspace-not-running",
    });
  });

  it("answers 502 when the executor does not answer, and starts nothing", async () => {
    const w = world("fails");
    expect(failureOf(await w.exec("m4lice000"))).toMatchObject({
      _tag: "WorkspaceBadGatewayError",
    });
    expect(w.created).toEqual([]);
  });

  it("runs an allowed exec as the user, recorded on the run, and asks once per executor", async () => {
    const w = world(allowed);
    const first = await w.exec("m4lice000");
    expect(Result.isSuccess(first) ? first.success.user : undefined).toBe("m4lice000");
    await w.exec("m4lice000");
    expect(w.checked).toEqual(["m4lice000"]);
    expect(w.created).toEqual([{ processUser: "m4lice000" }, { processUser: "m4lice000" }]);
    // On the as-user queue, naming the executor the user was checked on.
    expect(w.published).toEqual([
      { user: "m4lice000", checkedExecutorRunId: "run_1" },
      { user: "m4lice000", checkedExecutorRunId: "run_1" },
    ]);
  });

  it("refuses a user on the plain routes, which an older control plane would ignore", async () => {
    const w = world(allowed);
    const refused = failureOf(await w.exec("m4lice000", false));
    expect(refused).toMatchObject({ _tag: "WorkspaceConflictError", code: "user-unsupported" });
    expect(refused.message).toContain("POST /v1/workspaces/wks_1/exec-as-user");
    const session = await w.session("m4lice000", false);
    expect(JSON.stringify(session)).toContain("POST /v1/sessions/as-user");
    expect(w.checked).toEqual([]);
    expect(w.created).toEqual([]);
    expect(w.published).toEqual([]);
  });

  it("answers a queued exec run whose wake-up was lost, its dispatch committed with it", async () => {
    const w = world(allowed, { wakeFails: true });
    const ran = await w.exec("m4lice000");
    expect(Result.isSuccess(ran) ? ran.success.status : undefined).toBe("queued");
    // The worker's reaper wakes the dispatch; the run never waits with nothing behind it.
    expect(w.created).toEqual([{ processUser: "m4lice000" }]);
    expect(w.published).toEqual([{ user: "m4lice000", checkedExecutorRunId: "run_1" }]);
    expect(w.wakes).toEqual([]);
  });

  it("asks nothing for an exec without a user", async () => {
    const w = world(noCapability);
    const ran = await w.exec(undefined);
    expect(Result.isSuccess(ran)).toBe(true);
    expect(w.checked).toEqual([]);
    expect(w.created).toEqual([{}]);
    expect(w.published).toEqual([{}]);
  });

  it("refuses a session as a user the same way, before the run exists", async () => {
    const root = world(allowed);
    const refusedRoot = await root.session("root");
    expect(JSON.stringify(refusedRoot)).toContain("user-unsupported");
    expect(root.checked).toEqual([]);

    const old = world(noCapability);
    const refused = await old.session("40001");
    expect(JSON.stringify(refused)).toContain("SessionConflictError");
    expect(JSON.stringify(refused)).toContain("doesn't run processes as another user");
    expect(old.created).toEqual([]);
  });

  it("records an allowed session's user on its run", async () => {
    const w = world(allowed);
    await w.session("m4lice000");
    expect(w.checked).toEqual(["m4lice000"]);
    expect(w.created).toEqual([{ processUser: "m4lice000" }]);
  });
});

describe("a session as a user, on the connection that opens it", () => {
  it("asks the daemon again and opens nothing when it does not report exec.user", async () => {
    processUser.forgetProcessUserAnswers();
    const settled: string[] = [];
    let openCalls = 0;
    const daemon = fakeService<SealantSession>({
      // The pool drains every connection's events; this daemon sends none.
      events: Stream.never,
      closed: Effect.never,
      capabilities: Effect.succeed(capabilitiesReport(["restore.owner_map"])),
      openSession: () => {
        openCalls += 1;
        return Effect.die("never opened");
      },
    });
    const layer = Layer.mergeAll(
      testApiServices({ SEALANT_SERVICE_KEYS: "svc-test" }),
      Layer.succeed(
        WorkspaceRepo,
        fakeService<WorkspaceRepoService>({
          getWorkspaceById: () => Effect.succeed(workspace),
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
            getRuntimeInstanceByRunId: () =>
              Effect.succeed(
                runtimeInstanceRow({
                  runId: "run_1",
                  status: "ready",
                  adapter: "docker",
                  resourceId: "container-1",
                  reference: "container-1",
                  endpoint: null,
                }),
              ),
          }),
        ),
        Layer.succeed(
          WorkspaceRuntimeLaunchRepo,
          fakeService<WorkspaceRuntimeLaunchRepoService>({}),
        ),
        Layer.succeed(
          WorkspaceRuntimeRemainsRepo,
          fakeService<WorkspaceRuntimeRemainsRepoService>({}),
        ),
      ),
      Layer.succeed(
        WorkspaceAttemptRepo,
        fakeService({
          getAttemptSnapshotByRunId: () => Effect.succeed(undefined),
        }),
      ),
      Layer.succeed(
        RunRepo,
        fakeService<RunRepoService>({
          createRun: () => Effect.succeed(runRow()),
          markRunRunning: () => Effect.succeed(runRow()),
          markRunFailed: (input) =>
            Effect.sync(() => {
              settled.push(`run: ${input.errorMessage}`);
              return null;
            }),
        }),
      ),
      Layer.succeed(
        WorkspaceSessionRepo,
        fakeService({
          createSession: () => Effect.succeed(sessionRow()),
          markSessionEnded: (input) =>
            Effect.sync(() => {
              settled.push(`session: ${input.status}`);
              return sessionRow({ status: input.status });
            }),
        }),
      ),
      Layer.succeed(TelemetryQuery, fakeService({ hasEpoch: () => Effect.succeed(true) })),
      ControlPlaneEventBusLayer.layerMemory,
      Layer.succeed(DatabaseTransaction, { run: (effect) => effect }),
      DaemonConnectionsLayer.layer.pipe(
        Layer.provideMerge(
          Layer.succeed(SealantRuntime, fakeService({ connect: () => Effect.succeed(daemon) })),
        ),
      ),
      Layer.succeed(AccessTokenRepo, fakeService({})),
    );
    // The check (or a kept yes) said the executor can; the daemon reached to open it cannot.
    const exit = await Effect.runPromiseExit(
      sessionsModule
        .createSession({
          headers: { authorization: "Bearer svc-test" },
          payload: {
            workspaceId: workspace.id,
            ownerUserId: OWNER,
            argv: ["bash"],
            user: "m4lice000",
          },
          processUserChannel: { check: () => Effect.succeed({ supported: true, exitCode: 0 }) },
          asUser: true,
        })
        .pipe(Effect.provide(layer)),
    );
    expect(JSON.stringify(exit)).toContain("SessionConflictError");
    expect(JSON.stringify(exit)).toContain("doesn't run processes as another user");
    expect(openCalls).toBe(0);
    expect(settled).toEqual([
      "session: failed",
      expect.stringContaining("run: Workspace wks_1's sealantd doesn't run processes"),
    ]);
  });
});

describe("the control plane's features", () => {
  it("reports that it passes users through, and the per-person APIs it has", async () => {
    const index = await Effect.runPromise(systemModule.getIndex());
    expect(index.features).toEqual({
      // False on purpose: older SDKs read it as leave to send `user` on the plain routes.
      processUser: false,
      processUserRoutes: true,
      dotfilesApply: true,
      credentialsPartialPut: true,
      credentialsPiOpencode: true,
      captureOwnerMap: true,
      workspaceSshUser: true,
      personBinding: true,
      sshKeyRemovalEndsConnections: true,
      connectedAccountDefaults: true,
      connectedAccountLoginClass: true,
      kubernetesPersonLayout: true,
      credentialPlacements: true,
      connectedAccountApiKeys: true,
      connectedAccountEndpoints: true,
      inferenceAllowedLogin: true,
      execSync: true,
    });
  });
});

describe("inspectWorkspaceImage", () => {
  it("plans a MicroVM image without worker roles or artifact credentials", async () => {
    const blueprint = newWorkspaceSchema.parse({
      ...spec,
      target: { runtime: { family: "microvm" } },
    });
    const context = await loadMicrovmContextFiles();
    const planned = planMicrovmWorkspaceImage(blueprint, {
      agentPort: 8080,
      memoryMiB: 4096,
      contextDigest: context.digest,
    });
    let lookedUp: string | undefined;
    const result = await Effect.runPromise(
      workspacesModule
        .inspectWorkspaceImage({
          payload: { ownerUserId: OWNER, registryId: "default", spec: blueprint },
        })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              testApiEnv(),
              Layer.mergeAll(
                Layer.mock(WorkspaceBuildJobRepo, {
                  getLatestSucceededJobByPlanHash: (input) =>
                    Effect.sync(() => {
                      lookedUp = input.planHash;
                      return undefined;
                    }),
                }),
                Layer.mock(WorkspaceBuildJobStateRepo, {}),
              ),
              Layer.mock(WorkspaceAttemptRepo, {}),
            ),
          ),
        ),
    );
    expect(lookedUp).toBe(planned.planHash);
    expect(result.planHash).toBe(planned.planHash);
  });

  // The plan the build would make of this spec, on this machine's platform as the API plans it.
  const planHash = planWorkspaceImageBuild({
    platform: processImagePlatform(),
    blueprint: newWorkspaceSchema.parse(spec),
  }).planHash;

  const job = (probe: WorkspaceImageProbe | undefined) =>
    buildJobRow({
      id: "job_1",
      publicationId: null,
      publication: null,
      imageScope: null,
      repository: "sealant/workspaces/demo",
      tag: "plan-abc",
      runId: "run_built",
      status: "succeeded",
      publishedReference: "registry/sealant/workspaces/demo:plan-abc",
      publishedDigestReference: "registry/sealant/workspaces/demo@sha256:abc",
      publishedDigest: "sha256:abc",
      resultPayload: {
        builder: { id: "ubuntu", osFamily: "ubuntu" },
        artifacts: [
          {
            kind: "oci-image",
            name: "demo",
            path: "/tmp/demo.tar",
            reference: "demo:plan-abc",
            loader: "docker-load",
          },
        ],
        metadata: { notes: [], planHash, ...(probe === undefined ? {} : { imageProbe: probe }) },
      },
    });

  const inspect = (found: WorkspaceBuildJob | undefined, builtBy: string = OWNER) =>
    Effect.runPromise(
      workspacesModule
        .inspectWorkspaceImage({
          payload: { ownerUserId: OWNER, registryId: "default", spec },
        })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              testApiEnv(),
              Layer.mergeAll(
                Layer.succeed(
                  WorkspaceBuildJobRepo,
                  fakeService<WorkspaceBuildJobRepoService>({
                    getLatestSucceededJobByPlanHash: (input: { planHash: string }) =>
                      Effect.succeed(input.planHash === planHash ? found : undefined),
                  }),
                ),
                Layer.succeed(
                  WorkspaceBuildJobStateRepo,
                  fakeService<WorkspaceBuildJobStateRepoService>({}),
                ),
              ),
              Layer.succeed(
                WorkspaceAttemptRepo,
                fakeService<WorkspaceAttemptRepoService>({
                  getAttemptById: () => Effect.succeed(attemptRow({ ownerUserId: builtBy })),
                }),
              ),
            ),
          ),
        ),
    );

  // The image probe a managed image records (#327), able to run the layout.
  const capable: WorkspaceImageProbe = {
    version: 1,
    tools: {
      sudo: true,
      sudoSetuid: true,
      useradd: true,
      groupadd: true,
      setfacl: true,
      getfacl: true,
      setpriv: true,
      flock: true,
    },
    sudoersMend: true,
    sudoersIncludesDir: true,
    noNewPrivileges: false,
    passwdWritable: true,
    mendGroup: "present",
    reservedIdsInUse: [],
    personEnv: true,
    sharedDirs: [],
    gitTrustsWorktree: true,
    sealantd: { supports: ["dotfiles.user", "exec.user", "restore.owner_map"] },
  };
  const withoutSetpriv = { ...capable, tools: { ...capable.tools, setpriv: false } };

  it("answers the plan's image and what it lacks, before any create", async () => {
    const answer = await inspect(job(withoutSetpriv));
    expect(answer.planHash).toBe(planHash);
    expect(answer.publishedImage?.digest).toBe("sha256:abc");
    expect(answer.personLayout).toMatchObject({ status: "unsupported", missing: ["setpriv"] });
  });

  it("is unknown, never supported, while ACL support is undeclared or nothing is built", async () => {
    expect((await inspect(job(capable))).personLayout).toMatchObject({
      status: "unknown",
      missing: [],
      unknown: ["acl"],
      acl: "unknown",
    });
    expect((await inspect(job(undefined))).personLayout.status).toBe("unknown");
    const none = await inspect(undefined);
    expect(none.publishedImage).toBeUndefined();
    expect(none.personLayout.status).toBe("unknown");
  });

  it("inspects a native publication through its owner without exposing OCI coordinates or private receipts", async () => {
    const hash = "e".repeat(64);
    const runtime = {
      source: `ghcr.io/sealant-sh/sealantd-next:test@sha256:${hash}`,
      platform: "linux/amd64",
      manifest: hash,
      sealantd: hash,
      sealantctl: hash,
    };
    const publication = nativePublicationSchema.parse({
      kind: "boat-native",
      publicationId: "00000000-0000-4000-8000-000000000001",
      snapshot: {
        kind: "boat-saved-snapshot",
        owner: "00000000-0000-4000-8000-000000000002",
        build: "00000000-0000-4000-8000-000000000003",
        recipeHash: hash,
        receiptHash: hash,
        runtime,
        identity: {
          name: "saved-native",
          sourceSandboxId: "bx_23456789",
          createdAt: "2026-11-05T00:00:00.000Z",
          snapshotId: "snapshot-exact",
        },
      },
      evidence: {
        recipeHash: hash,
        receiptHash: hash,
        assetsHash: hash,
        runtime,
        receipt: "private-installation-receipt",
        imageProbe: capable,
        daemonRecovery: "supported",
        executorRecovery: "unverified",
      },
    });
    const planned: unknown[] = [],
      lookups: unknown[] = [];
    const found = {
      ...job(capable),
      publication,
      publicationId: publication.publicationId,
      imageScope: { kind: "owner" as const, ownerUserId: OWNER },
      publishedReference: null,
      publishedDigestReference: null,
      publishedDigest: null,
    };
    const answer = await Effect.runPromise(
      workspacesModule
        .inspectWorkspaceImage({
          payload: {
            ownerUserId: OWNER,
            registryId: "default",
            spec: {
              ...spec,
              target: { os: { family: "ubuntu" }, runtime: { family: "boat", mode: "require" } },
            },
          },
        })
        .pipe(
          Effect.provide(
            Layer.mergeAll(
              testApiEnv(),
              Layer.succeed(BoatImageInspection, {
                plan: (blueprint) => {
                  planned.push(blueprint);
                  return Effect.succeed({ planHash: hash });
                },
              }),
              Layer.mergeAll(
                Layer.mock(WorkspaceBuildJobRepo, {
                  getLatestSucceededJobByPlanHash: (input) => {
                    lookups.push(input);
                    return Effect.succeed(found);
                  },
                }),
                Layer.mock(WorkspaceBuildJobStateRepo, {}),
              ),
              Layer.mock(WorkspaceAttemptRepo, { getAttemptById: () => Effect.succeed(undefined) }),
            ),
          ),
        ),
    );
    expect(planned).toHaveLength(1);
    expect(lookups).toEqual([
      { registryId: "default", planHash: hash, imageScope: { kind: "owner", ownerUserId: OWNER } },
    ]);
    expect(answer).toMatchObject({
      planHash: hash,
      publication: {
        kind: "boat-native",
        publicationId: publication.publicationId,
        snapshot: { identity: publication.snapshot.identity },
        evidence: { recipeHash: hash, executorRecovery: "unverified" },
      },
    });
    expect(answer.publishedImage).toBeUndefined();
    expect(answer.publication).not.toHaveProperty("evidence.receipt");
    expect(answer.publication).not.toHaveProperty("evidence.imageProbe");
  });

  it("names the image only to the owner who built it", async () => {
    const answer = await inspect(job(withoutSetpriv), "usr_bob");
    expect(answer.publishedImage).toBeUndefined();
    expect(answer.personLayout.status).toBe("unknown");
  });
});
