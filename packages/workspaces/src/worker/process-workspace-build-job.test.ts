import { existsSync, readFileSync, rmSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it, vi } from "@effect/vitest";
import {
  claudeSetupTokenCredentials,
  claudeCredentialsCopy,
  codexAuthJsonCopy,
  type CredentialCipherService,
} from "@sealant/credentials";
import {
  ConnectedAccountRepo,
  CredentialPlacementRepo,
  GitHubInstallationRepo,
  LAUNCH_OWNERSHIP_LOST_MESSAGE,
  LAUNCH_RETAINED_ERROR_CODE,
  WorkspaceCaptureDrainRepoUnexpectedError,
  WorkspaceRuntimeInstanceRepoInvariantError,
  WorkspaceRuntimeInstanceRepoUnexpectedError,
  GitHubInstallationRepositoryCacheRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  WorkspaceCaptureDrainRepo,
  WorkspaceCredentialHomeRepo,
  WorkspaceRuntimeInstanceRepo,
  type ConnectedAccountRepoService,
  type ConnectedAccountStatus,
  type GitHubAppInstallation,
  type GitHubInstallationRepoService,
  type GitHubInstallationRepositoryCacheRepoService,
  type WorkspaceAttemptRepoService,
  type WorkspaceBuildJob,
  type WorkspaceBuildJobRepoService,
  type WorkspaceCaptureDrainRepoService,
  type UpsertWorkspaceRuntimeInstanceInput,
  type WorkspaceRuntimeInstanceRepoService,
  ConnectedAccountSyncRepo,
  type ConnectedAccountSyncRepoService,
  ConnectedAccountBindingRepo,
  type ConnectedAccountBindingRepoService,
  WorkspaceBuildJobStateRepo,
  type WorkspaceBuildJobStateRepoService,
  WorkspaceCaptureObservationRepo,
  type WorkspaceCaptureObservationRepoService,
  WorkspaceCaptureDeletionRepo,
  type WorkspaceCaptureDeletionRepoService,
  WorkspaceCaptureRecoveryRepo,
  type WorkspaceCaptureRecoveryRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
  WorkspaceBuildJobRepoUnexpectedError,
  ResourceDomainRepo,
  type ResourceDomainRepoService,
  WorkspaceEgressRepo,
  type WorkspaceEgressRepoService,
  WorkspaceRepo,
  type WorkspaceRepoService,
} from "@sealant/db";
import {
  type InMemoryCredentialHomes,
  makeInMemoryCredentialHomes,
} from "@sealant/db/testing/credential-homes";
import { fakeService } from "@sealant/db/testing/fake-service";
import {
  attemptRow,
  buildJobRow,
  connectedAccountRow,
  githubInstallationRepositoryRow,
  githubInstallationRow,
  runtimeInstanceRow,
} from "@sealant/db/testing/rows";
import type { GitHubSourceIntegration } from "@sealant/source-integrations";
import type { NewWorkspace, WorkspaceBuild, WorkspaceImageProbe } from "@sealant/validators";
import {
  Cause,
  Context,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Predicate,
  Result,
  Tracer,
} from "effect";

import { planWorkspaceImageBuild } from "../buildkit/index.js";
import {
  createDockerWorkspaceImageBuilder,
  type DockerWorkspaceImageBuilderOptions,
  type WorkspaceImageBuilder,
} from "../images/index.js";
import type { RegistryClient } from "../registry/index.js";
import {
  homeScriptStdin,
  launchHomeGeneration,
  LaunchRetainedError,
  type RuntimeAdapter,
} from "../runtime/index.js";
import {
  type PromiseLaunch,
  type PromiseStop,
  callHook,
  effectCalls,
} from "../runtime/runtime-adapter.fixture.js";
import { WorkspaceBuildJobProcessingError } from "./errors.js";
import {
  dotfilesStagingRoot,
  processWorkspaceBuildJobEffect,
  type ProcessWorkspaceBuildJobEffectOptions,
  DEFAULT_LAUNCH_LEASE_MS,
} from "./process-workspace-build-job.js";

const workspaceBuildJobRepoStub = (
  overrides: {
    readonly claimJobById?: () => WorkspaceBuildJob | null;
    readonly getLatestSucceededJobByPlanHash?: () => WorkspaceBuildJob | undefined;
  } = {},
) => ({
  claimJobById: vi.fn((_input: { id: string; workerId: string; leaseDurationMs: number }) =>
    Effect.succeed(overrides.claimJobById?.() ?? null),
  ),
  getLatestSucceededJobByPlanHash: vi.fn((_input: { registryId: string; planHash: string }) =>
    Effect.succeed(overrides.getLatestSucceededJobByPlanHash?.() ?? undefined),
  ),
  markJobSucceeded: vi.fn((_input: unknown) =>
    Effect.succeed<WorkspaceBuildJob | null>(buildJobRow({ status: "succeeded" })),
  ),
  markJobFailed: vi.fn((_input: unknown) => Effect.succeed(buildJobRow({ status: "failed" }))),
  clearSecretEnv: vi.fn((_id: string) => Effect.void),
});

const workspaceAttemptRepoStub = () => ({
  markAttemptRunning: vi.fn((_input: { id: string }) => Effect.succeed(null)),
  markAttemptSucceeded: vi.fn((_input: { id: string }) => Effect.succeed(null)),
  markAttemptFailed: vi.fn((_input: { id: string }) => Effect.succeed(null)),
});

const workspaceRuntimeInstanceRepoStub = () => ({
  upsertRuntimeInstance: vi.fn((_input: unknown) => Effect.succeed(runtimeInstanceRow())),
  renewLaunchLease: vi.fn((_input: { runId: string; owner: string; leaseMs: number }) =>
    Effect.succeed(true),
  ),
});

const githubInstallationRepoStub = (
  options: { status?: GitHubAppInstallation["status"] } = {},
) => ({
  getInstallationById: vi.fn((installationId: string) => {
    if (installationId !== "gh_installation_1") {
      return Effect.succeed(undefined);
    }

    return Effect.succeed(
      githubInstallationRow({
        id: "gh_installation_1",
        provider: "github",
        externalInstallationId: "1001",
        externalAccountId: "2001",
        accountLogin: "sealant-ops",
        accountType: "organization",
        targetType: "organization",
        status: options.status ?? "active",
        permissions: { contents: "read", metadata: "read" },
        repositorySelection: "all",
        installedAt: new Date("2026-03-20T12:00:00.000Z"),
        suspendedAt:
          options.status === "active" || options.status === undefined ? null : new Date(),
        lastSyncedAt: new Date("2026-03-24T12:00:00.000Z"),
        createdAt: new Date("2026-03-20T12:00:00.000Z"),
        updatedAt: new Date("2026-03-24T12:00:00.000Z"),
      }),
    );
  }),
});

const githubInstallationRepositoryCacheStub = () => ({
  getInstallationRepositoryById: vi.fn((installationRepositoryId: string) => {
    if (installationRepositoryId !== "gh_installation_repo_1") {
      return Effect.succeed(undefined);
    }

    return Effect.succeed(
      githubInstallationRepositoryRow({
        id: "gh_installation_repo_1",
        installationId: "gh_installation_1",
        repositoryId: "repo_core",
        externalRepositoryId: "3001",
        owner: "sealant-ops",
        name: "core",
        fullName: "sealant-ops/core",
        defaultBranch: "main",
        isPrivate: true,
        isArchived: false,
        pushedAt: null,
        lastSyncedAt: new Date("2026-03-24T12:00:00.000Z"),
        createdAt: new Date("2026-03-20T12:00:00.000Z"),
        updatedAt: new Date("2026-03-24T12:00:00.000Z"),
        removedAt: null,
      }),
    );
  }),
});

const githubSourceIntegrationStub = (): GitHubSourceIntegration => {
  return {
    isConfigured: () => true,
    createAppJwt: () => Effect.succeed("jwt"),
    isWebhookVerificationConfigured: () => false,
    verifyWebhookSignature: () => false,
    createInstallationAccessToken: vi.fn((_externalInstallationId: string) =>
      Effect.succeed({
        token: "github-installation-token",
        expiresAt: new Date("2026-03-26T12:00:00.000Z"),
      }),
    ),
    getInstallation: vi.fn(() => Effect.die("not implemented")),
    listInstallationRepositories: vi.fn(() => Effect.succeed([])),
  };
};

const createRuntimeAdapterStub = (
  id: RuntimeAdapter["id"],
  options: {
    supports?: RuntimeAdapter["supports"];
    launch?: PromiseLaunch;
    stop?: PromiseStop;
  } = {},
): RuntimeAdapter => {
  return {
    id,
    supports: options.supports ?? vi.fn(() => ({ supported: true as const })),
    ...effectCalls({
      launch:
        options.launch ??
        vi.fn(async () => ({
          adapter: id,
          resourceId: "resource_123",
          reference: "sealant-resource",
          status: "running" as const,
        })),
      stop:
        options.stop ??
        vi.fn(async () => ({
          adapter: id,
          resourceId: "resource_123",
          outcome: "stopped" as const,
        })),
    }),
  };
};

/** A span's name; an external span (a remote parent) has none. */
const spanName = (span: Tracer.AnySpan | undefined): string | undefined =>
  span !== undefined && "name" in span ? span.name : undefined;

/** The span a local span was started under. */
const parentOfSpan = (span: Tracer.AnySpan | undefined): Tracer.AnySpan | undefined =>
  span !== undefined && "parent" in span ? Option.getOrUndefined(span.parent) : undefined;

const probeOf = (supports: readonly string[]): WorkspaceImageProbe => ({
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
  sealantd: { schemaVersion: 1, supports: [...supports] },
});

const createCompileResult = (
  input: {
    readonly id?: "nix" | "fedora" | "arch";
    readonly path?: string;
    readonly reference?: string;
    readonly name?: string;
  } = {},
): WorkspaceBuild => {
  const id = input.id ?? "nix";

  return {
    builder: {
      id,
      osFamily: id,
    },
    artifacts: [
      {
        kind: "oci-image",
        name: input.name ?? "demo",
        path: input.path ?? "/tmp/demo.tar",
        reference: input.reference ?? "demo:opencode",
        loader: "docker-load",
      },
    ],
  };
};

const createWorkspaceBuildSpec = (
  input: {
    readonly url?: string;
    readonly ref?: string;
    readonly authRef?: string;
    readonly osFamily?: "auto" | "nix" | "fedora" | "arch";
    readonly runtimeFamily?: "auto" | "docker" | "k8s" | "k3s";
    readonly runtimeMode?: "prefer" | "require";
    readonly startupCommand?: string;
    readonly sshEnabled?: boolean;
    readonly inputSources?: NewWorkspace["sources"]["inputs"];
    readonly credentialRefs?: NewWorkspace["runtime"]["credentialRefs"];
    readonly packages?: NewWorkspace["tooling"]["packages"];
    readonly applyDotfiles?: boolean;
    readonly dotfilesArchives?: NewWorkspace["runtime"]["dotfilesArchives"];
    readonly userEnv?: NewWorkspace["runtime"]["userEnv"];
  } = {},
): NewWorkspace => {
  return {
    version: "1",
    sources: {
      workspace: {
        kind: "git",
        provider: "generic",
        url: input.url ?? "https://github.com/example/repo",
        ref: input.ref ?? "main",
        ...(input.authRef === undefined ? {} : { authRef: input.authRef }),
      },
      inputs: input.inputSources ?? [],
      mounts: [],
    },
    harness: {
      id: "opencode",
    },
    access: {
      ssh: {
        enabled: input.sshEnabled ?? false,
        listenPort: 2222,
      },
    },
    tooling: {
      packages: input.packages ?? [],
    },
    customization: {
      defaultShell: "bash",
      dotfilesManager: "auto",
      dotfilesTarget: "home",
      applyDotfiles: input.applyDotfiles ?? true,
      dotfilesBootstrap: true,
    },
    lifecycle: {
      setup: [],
      startup: {
        steps: [],
        foreground:
          input.startupCommand === undefined
            ? {
                kind: "harness",
              }
            : {
                kind: "command",
                run: input.startupCommand,
                shell: "bash",
              },
      },
    },
    runtime: {
      env: {},
      userEnv: input.userEnv ?? {},
      credentialRefs: input.credentialRefs ?? [],
      dotfilesArchives: input.dotfilesArchives ?? [],
      workspaceRoot: "/workspace",
      workingDirectory: "/workspace/repo",
      persistence: "ephemeral",
      envFrom: [],
      kubernetes: {},
      ociRuntime: "runc",
      network: {
        outbound: true,
        cloudMetadata: false,
      },
    },
    target: {
      os: {
        family: input.osFamily ?? "nix",
        mode: "prefer",
      },
      runtime: {
        family: input.runtimeFamily ?? "auto",
        mode: input.runtimeMode ?? "prefer",
      },
    },
  };
};

/** A real resolved plan, for planner stubs whose plan the worker passes on to replaced builders. */
const plannedImage = planWorkspaceImageBuild({
  blueprint: createWorkspaceBuildSpec({ osFamily: "fedora" }),
  platform: "linux/amd64",
}).imagePlan;

const successRegistryClient = (): RegistryClient =>
  fakeService<RegistryClient>({
    publishOciImage: vi.fn(async () => ({
      repository: "sealant/workspaces/demo",
      tag: "opencode",
      reference: "127.0.0.1:5000/sealant/workspaces/demo:opencode",
      digestReference: "127.0.0.1:5000/sealant/workspaces/demo@sha256:test",
      digest: "sha256:test",
    })),
  });

const provideRepos = (stubs: {
  readonly jobs: Partial<WorkspaceBuildJobRepoService & WorkspaceBuildJobStateRepoService>;
  readonly runtimeInstances: Partial<
    WorkspaceRuntimeInstanceRepoService &
      WorkspaceRuntimeLaunchRepoService &
      WorkspaceRuntimeRemainsRepoService
  >;
  readonly attempts: Partial<WorkspaceAttemptRepoService>;
  readonly installations?: Partial<GitHubInstallationRepoService>;
  readonly installationRepositories?: Partial<GitHubInstallationRepositoryCacheRepoService>;
  readonly connectedAccounts?: Partial<
    ConnectedAccountRepoService &
      ConnectedAccountSyncRepoService &
      ConnectedAccountBindingRepoService
  >;
  /** The workspace a run belongs to; default: none, so nothing is labelled or pinned. */
  readonly workspaces?: Partial<WorkspaceRepoService>;
  /** The workspace's egress store; default: no revocations. */
  readonly egress?: Partial<WorkspaceEgressRepoService>;
  /** Who may use a domain's images; default: nobody. */
  readonly domains?: Partial<ResourceDomainRepoService>;
  /** Where a launch records the logins it wrote; default: an empty in-memory store. */
  readonly credentialHomes?: InMemoryCredentialHomes;
  /** Where a capture launch keeps its recovery credential; default: every write succeeds. */
  readonly captureDrains?: Partial<
    WorkspaceCaptureDrainRepoService &
      WorkspaceCaptureObservationRepoService &
      WorkspaceCaptureDeletionRepoService &
      WorkspaceCaptureRecoveryRepoService
  >;
}) =>
  Layer.mergeAll(
    ((stub) =>
      Layer.mergeAll(
        Layer.succeed(WorkspaceCaptureDrainRepo, fakeService(stub)),
        Layer.succeed(WorkspaceCaptureObservationRepo, fakeService(stub)),
        Layer.succeed(WorkspaceCaptureDeletionRepo, fakeService(stub)),
        Layer.succeed(WorkspaceCaptureRecoveryRepo, fakeService(stub)),
      ))(stubs.captureDrains ?? { storeCaptureToken: () => Effect.void }),
    Layer.mergeAll(
      Layer.succeed(WorkspaceBuildJobRepo, fakeService(stubs.jobs)),
      Layer.succeed(WorkspaceBuildJobStateRepo, fakeService(stubs.jobs)),
    ),
    Layer.mergeAll(
      Layer.mergeAll(
        Layer.succeed(WorkspaceRuntimeInstanceRepo, fakeService(stubs.runtimeInstances)),
        Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService(stubs.runtimeInstances)),
        Layer.succeed(WorkspaceRuntimeRemainsRepo, fakeService(stubs.runtimeInstances)),
      ),
      Layer.succeed(WorkspaceRuntimeLaunchRepo, fakeService(stubs.runtimeInstances)),
      Layer.succeed(WorkspaceRuntimeRemainsRepo, fakeService(stubs.runtimeInstances)),
    ),
    Layer.succeed(
      WorkspaceAttemptRepo,
      // The launch reads its attempt's control scope: by default an attempt that names none.
      fakeService({ getAttemptById: () => Effect.succeed(undefined), ...stubs.attempts }),
    ),
    Layer.succeed(GitHubInstallationRepo, fakeService(stubs.installations ?? {})),
    Layer.succeed(
      GitHubInstallationRepositoryCacheRepo,
      fakeService(stubs.installationRepositories ?? {}),
    ),
    Layer.mergeAll(
      Layer.succeed(ConnectedAccountRepo, fakeService(stubs.connectedAccounts ?? {})),
      Layer.succeed(ConnectedAccountSyncRepo, fakeService(stubs.connectedAccounts ?? {})),
      Layer.succeed(ConnectedAccountBindingRepo, fakeService(stubs.connectedAccounts ?? {})),
    ),
    Layer.mergeAll(
      Layer.succeed(
        WorkspaceRepo,
        fakeService({
          getWorkspaceByAttemptId: () => Effect.succeed(undefined),
          ...stubs.workspaces,
        }),
      ),
      Layer.succeed(
        WorkspaceEgressRepo,
        fakeService({
          tombstones: () =>
            Effect.succeed({
              revocationWatermark: 0,
              revokedSecretIds: [],
              revokedHosts: [],
              revokedAll: false,
            }),
          ...stubs.egress,
        }),
      ),
      Layer.succeed(
        ResourceDomainRepo,
        fakeService({ canUseImages: () => Effect.succeed(false), ...stubs.domains }),
      ),
    ),
    ((homes) =>
      Layer.mergeAll(
        Layer.succeed(WorkspaceCredentialHomeRepo, homes.service),
        Layer.succeed(CredentialPlacementRepo, homes.placements),
      ))(stubs.credentialHomes ?? makeInMemoryCredentialHomes(() => [])),
  );

/**
 * What a test says about the build, in the terms these tests were written in: the adapters, and
 * the compiler and planner the Docker builder runs. The pipeline itself takes registered runtimes
 * (an adapter plus the builder of its image), so `baseOptions` pairs every adapter with one Docker
 * builder made from those seams, or with the `imageBuilder` a test supplies.
 */
interface BuildJobTestOverrides extends Partial<
  Omit<ProcessWorkspaceBuildJobEffectOptions, "runtimes">
> {
  readonly runtimeAdapters?: readonly RuntimeAdapter[];
  readonly compileWorkspaceSpec?: DockerWorkspaceImageBuilderOptions["compileWorkspaceSpec"];
  readonly planWorkspaceSpec?: DockerWorkspaceImageBuilderOptions["planWorkspaceSpec"];
  readonly imageBuilder?: WorkspaceImageBuilder;
}

const baseOptions = (overrides: BuildJobTestOverrides): ProcessWorkspaceBuildJobEffectOptions => {
  const {
    runtimeAdapters = [createRuntimeAdapterStub("docker")],
    compileWorkspaceSpec,
    planWorkspaceSpec,
    imageBuilder,
    ...rest
  } = overrides;
  const registryClient = rest.registryClient ?? successRegistryClient();
  const builder =
    imageBuilder ??
    createDockerWorkspaceImageBuilder({
      platform: "linux/amd64",
      registryClient,
      ...(compileWorkspaceSpec === undefined ? {} : { compileWorkspaceSpec }),
      ...(planWorkspaceSpec === undefined ? {} : { planWorkspaceSpec }),
    });
  return {
    jobId: "job_123",
    workerId: "worker-test",
    leaseDurationMs: 60000,
    defaultRuntimeAdapterId: "docker",
    ...rest,
    registryClient,
    runtimes: runtimeAdapters.map((adapter) => ({
      kind: "oci" as const,
      adapter,
      imageBuilder: builder,
    })),
  };
};

const fakeCredentialCipher: CredentialCipherService = {
  encrypt: (plaintext) => Effect.succeed({ sealed: `sealed:${plaintext}`, keyId: "k-test" }),
  decrypt: (sealed) => Effect.succeed(sealed.slice("sealed:".length)),
};

/** A capture job's sealed secret env: the capture token the control plane seals for it. */
const SEALED_CAPTURE_TOKEN = `sealed:${JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mct_test" })}`;

const connectedAccountStub = (input: {
  readonly id: string;
  readonly provider: "claude" | "codex" | "github";
  readonly payload: Record<string, unknown>;
  readonly status?: ConnectedAccountStatus;
}) => ({
  ...connectedAccountRow(),
  isDefault: false,
  id: input.id,
  ownerUserId: "usr_1",
  provider: input.provider,
  name: "default",
  kind: "oauth-token",
  status: input.status ?? "active",
  credentialRevision: 1,
  encryptedPayload: `sealed:${JSON.stringify(input.payload)}`,
  encryptionKeyId: "k-test",
  payloadSha256: "sha",
  metadata: {},
  createdAt: new Date("2026-06-01T00:00:00.000Z"),
  updatedAt: new Date("2026-06-01T00:00:00.000Z"),
  lastUsedAt: null,
  lastSyncedAt: null,
  invalidAt: null,
  archivedAt: null,
});

const CODEX_KEY = "sk-proj-FAKE-codex-key-for-the-launch-tests-wxyz";

describe("processWorkspaceBuildJobEffect", () => {
  it.effect("passes selected packages from the build job to the image compiler", () => {
    const packages = [{ id: "bat" }, { id: "lazygit" }, { id: "python" }];
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_packages",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "arch", packages }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "arch" }));

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_packages",
          compileWorkspaceSpec,
        }),
      );

      expect(compileWorkspaceSpec).toHaveBeenCalledWith(
        expect.objectContaining({
          tooling: expect.objectContaining({ packages }),
        }),
      );
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect(
    "launches nothing when another worker took the job over under the build (review 5 #1)",
    () => {
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_taken_over",
            runId: "run_taken_over",
            attemptCount: 1,
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: createWorkspaceBuildSpec({ osFamily: "arch" }),
          }),
      });
      // The lease expired under the build and another worker claimed the job: the claim-fenced
      // success write answers null.
      jobs.markJobSucceeded.mockImplementation(() => Effect.succeed(null));
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const adapter = createRuntimeAdapterStub("docker");

      return Effect.gen(function* () {
        const result = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_taken_over",
            runtimeAdapters: [adapter],
            compileWorkspaceSpec: async () => createCompileResult({ id: "arch" }),
          }),
        );
        expect(result).toBeNull();
        expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "job_taken_over",
            claim: { workerId: "worker-test", attemptCount: 1 },
          }),
        );
        expect(adapter.launch).not.toHaveBeenCalled();
        expect(runtimeInstances.upsertRuntimeInstance).not.toHaveBeenCalled();
        expect(jobs.markJobFailed).not.toHaveBeenCalled();
        expect(attempts.markAttemptFailed).not.toHaveBeenCalled();
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    },
  );

  it.effect("skips build and publish when the plan hash matches a published image", () => {
    const priorPlanHash = "a".repeat(64);
    // The prior build's probe of the image it published: the reused image is that image.
    const priorProbe: WorkspaceImageProbe = {
      version: 1,
      tools: {
        sudo: true,
        sudoSetuid: true,
        useradd: true,
        groupadd: true,
        setfacl: true,
        getfacl: true,
        setpriv: true,
      },
      sudoersMend: true,
      sudoersIncludesDir: true,
      noNewPrivileges: false,
      passwdWritable: true,
      mendGroup: "present",
      reservedIdsInUse: [],
      personEnv: true,
      sharedDirs: ["/opt/mise"],
      gitTrustsWorktree: true,
      sealantd: null,
    };
    const jobs = workspaceBuildJobRepoStub({
      // The new create has its own fresh repository:tag (the SDK stamps a random tag per
      // create) — only the plan hash links it to the prior publish.
      claimJobById: () =>
        buildJobRow({
          id: "job_reuse",
          runId: null,
          registryId: "local-zot",
          repository: "session-bbbb",
          tag: "sdk-22222222",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
      getLatestSucceededJobByPlanHash: () =>
        buildJobRow({
          id: "job_prior",
          status: "succeeded",
          registryId: "local-zot",
          repository: "session-aaaa",
          tag: "sdk-11111111",
          resultPayload: {
            ...createCompileResult({ id: "fedora" }),
            metadata: {
              defaultArtifactName: "sealant-workspace-fedora",
              notes: [],
              planHash: priorPlanHash,
              imageProbe: priorProbe,
            },
          },
          publishedReference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
          publishedDigestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
          publishedDigest: "sha256:prior",
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "fedora" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: "FROM fedora:41",
      planHash: priorPlanHash,
    }));
    const headManifest = vi.fn(async () => "sha256:prior");
    const registryClient = fakeService<RegistryClient>({
      publishOciImage: vi.fn(async () => {
        throw new Error("publishOciImage must not run on the reuse path");
      }),
      headManifest,
    });
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      const published = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_reuse",
          compileWorkspaceSpec,
          planWorkspaceSpec,
          registryClient,
          runtimeAdapters: [runtimeAdapter],
        }),
      );

      expect(compileWorkspaceSpec).not.toHaveBeenCalled();
      expect(jobs.getLatestSucceededJobByPlanHash).toHaveBeenCalledWith({
        registryId: "local-zot",
        planHash: priorPlanHash,
      });
      // The liveness check HEADs the PRIOR publish's tag — the new job's tag was never pushed.
      expect(headManifest).toHaveBeenCalledWith("session-aaaa", "sdk-11111111");
      expect(published?.kind === "oci" ? published.image : undefined).toEqual(
        expect.objectContaining({
          digestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
        }),
      );
      expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "job_reuse",
          builderId: "fedora",
          publication: expect.objectContaining({
            kind: "oci",
            image: expect.objectContaining({
              reference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
              digest: "sha256:prior",
            }),
          }),
          resultPayload: expect.objectContaining({
            metadata: expect.objectContaining({
              planHash: priorPlanHash,
              imageProbe: priorProbe,
            }),
          }),
        }),
      );
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          publication: expect.objectContaining({
            kind: "oci",
            image: expect.objectContaining({ digest: "sha256:prior" }),
          }),
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("builds fresh when the registry tag no longer points at the recorded digest", () => {
    const priorPlanHash = "b".repeat(64);
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_stale_digest",
          runId: null,
          registryId: "local-zot",
          repository: "session-bbbb",
          tag: "sdk-22222222",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
      getLatestSucceededJobByPlanHash: () =>
        buildJobRow({
          id: "job_prior",
          status: "succeeded",
          registryId: "local-zot",
          repository: "session-aaaa",
          tag: "sdk-11111111",
          resultPayload: {
            ...createCompileResult({ id: "fedora" }),
            metadata: { notes: [], planHash: priorPlanHash },
          },
          publishedReference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
          publishedDigestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
          publishedDigest: "sha256:prior",
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "fedora" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: "FROM fedora:41",
      planHash: priorPlanHash,
    }));
    const publishOciImage = vi.fn(async () => ({
      repository: "sealant/workspaces/demo",
      tag: "opencode",
      reference: "127.0.0.1:5000/sealant/workspaces/demo:opencode",
      digestReference: "127.0.0.1:5000/sealant/workspaces/demo@sha256:fresh",
      digest: "sha256:fresh",
    }));
    const registryClient = fakeService<RegistryClient>({
      publishOciImage,
      // The tag was re-pushed (or GC'd) out-of-band: the recorded digest is gone.
      headManifest: vi.fn(async () => "sha256:overwritten"),
    });

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_stale_digest",
          compileWorkspaceSpec,
          planWorkspaceSpec,
          registryClient,
        }),
      );

      expect(compileWorkspaceSpec).toHaveBeenCalledTimes(1);
      expect(publishOciImage).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("publishes a fresh build under plan-keyed coordinates, not the create's name", () => {
    const planHash = "d".repeat(64);
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_plan_named",
          runId: null,
          registryId: "local-zot",
          repository: "wt-1ba1c80a-875b-4c0e-9b9c-2fd0d01f2fe0",
          tag: "sdk-44444444",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "fedora" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: "FROM fedora:41",
      planHash,
    }));
    const registryClient = successRegistryClient();

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_plan_named",
          compileWorkspaceSpec,
          planWorkspaceSpec,
          registryClient,
        }),
      );

      // The worktree's name never reaches the registry: the plan does.
      // oxlint-disable-next-line typescript/unbound-method -- a vi.fn stub, read to assert on its calls; nothing binds this.
      expect(registryClient.publishOciImage).toHaveBeenCalledWith(
        expect.objectContaining({
          repository: "sealant-workspace-fedora",
          tag: "plan-dddddddddddd",
        }),
      );
      expect(planWorkspaceSpec).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("HEADs the tag a prior job actually published, not the name it was asked for", () => {
    const priorPlanHash = "e".repeat(64);
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_reuse_plan",
          runId: null,
          registryId: "local-zot",
          repository: "wt-2222",
          tag: "sdk-22222222",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
      getLatestSucceededJobByPlanHash: () =>
        buildJobRow({
          id: "job_prior_plan",
          status: "succeeded",
          registryId: "local-zot",
          // What the client asked for…
          repository: "wt-1111",
          tag: "sdk-11111111",
          resultPayload: {
            ...createCompileResult({ id: "fedora" }),
            metadata: {
              defaultArtifactName: "sealant-workspace-fedora",
              notes: [],
              planHash: priorPlanHash,
            },
          },
          // …and where the worker put it.
          publishedReference: "127.0.0.1:5000/sealant-workspace-fedora:plan-eeeeeeeeeeee",
          publishedDigestReference: "127.0.0.1:5000/sealant-workspace-fedora@sha256:prior",
          publishedDigest: "sha256:prior",
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "fedora" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: "FROM fedora:41",
      planHash: priorPlanHash,
    }));
    const headManifest = vi.fn(async () => "sha256:prior");
    const registryClient = fakeService<RegistryClient>({
      publishOciImage: vi.fn(async () => {
        throw new Error("publishOciImage must not run on the reuse path");
      }),
      headManifest,
    });

    return Effect.gen(function* () {
      const published = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_reuse_plan",
          compileWorkspaceSpec,
          planWorkspaceSpec,
          registryClient,
        }),
      );

      expect(headManifest).toHaveBeenCalledWith("sealant-workspace-fedora", "plan-eeeeeeeeeeee");
      expect(compileWorkspaceSpec).not.toHaveBeenCalled();
      expect(published?.kind === "oci" ? published.image : undefined).toEqual(
        expect.objectContaining({
          repository: "sealant-workspace-fedora",
          tag: "plan-eeeeeeeeeeee",
          reference: "127.0.0.1:5000/sealant-workspace-fedora:plan-eeeeeeeeeeee",
        }),
      );
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("builds fresh when no prior published plan hash exists", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_no_prior",
          runId: null,
          registryId: "local-zot",
          repository: "session-bbbb",
          tag: "sdk-33333333",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "fedora" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: "FROM fedora:41",
      planHash: "c".repeat(64),
    }));

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_no_prior",
          compileWorkspaceSpec,
          planWorkspaceSpec,
        }),
      );

      expect(planWorkspaceSpec).toHaveBeenCalledTimes(1);
      expect(compileWorkspaceSpec).toHaveBeenCalledTimes(1);
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("resolves connected-account refs into launch credential env + files", () => {
    const codexAuthJson = JSON.stringify({ tokens: { refresh_token: "rt" } });
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_credentials",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            osFamily: "nix",
            credentialRefs: [
              { provider: "claude", ref: "connected-account:cacc_claude" },
              { provider: "codex", ref: "connected-account:cacc_codex" },
            ],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const accountRows = [
      connectedAccountStub({
        id: "cacc_claude",
        provider: "claude",
        payload: { token: "sk-ant-oat01-test" },
      }),
      {
        ...connectedAccountStub({
          id: "cacc_codex",
          provider: "codex",
          payload: { authJson: codexAuthJson },
        }),
        kind: "auth-json",
      },
    ];
    const connectedAccounts = {
      getById: vi.fn((id: string) =>
        Effect.succeed(accountRows.find((account) => account.id === id)),
      ),
      updateSyncState: vi.fn((_input: unknown) => Effect.succeed(accountRows[0])),
    };
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_credentials",
          runtimeAdapters: [runtimeAdapter],
          credentialCipher: fakeCredentialCipher,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          credentialEnv: { CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-test" },
          credentialFiles: [
            {
              path: "$HOME/.codex/auth.json",
              contentBase64: Buffer.from(codexAuthJsonCopy(codexAuthJson), "utf8").toString(
                "base64",
              ),
              mode: "600",
            },
          ],
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
      expect(connectedAccounts.updateSyncState).toHaveBeenCalledTimes(2);
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts, connectedAccounts })));
  });

  it.effect("injects a session-file claude account as a file, never the env var", () => {
    const claudeCredentialsJson = JSON.stringify({
      claudeAiOauth: { accessToken: "sk-ant-oat01-session", expiresAt: 1_750_000_000_000 },
    });
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_claude_session",
          // A real run id so the launch records its runtime instance row (asserted below).
          runId: "run_claude_session",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            osFamily: "nix",
            credentialRefs: [{ provider: "claude", ref: "connected-account:cacc_claude_session" }],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const accountRows = [
      {
        ...connectedAccountStub({
          id: "cacc_claude_session",
          provider: "claude",
          payload: { credentialsJson: claudeCredentialsJson },
        }),
        kind: "credentials-json",
      },
    ];
    const connectedAccounts = {
      getById: vi.fn((id: string) =>
        Effect.succeed(accountRows.find((account) => account.id === id)),
      ),
      updateSyncState: vi.fn((_input: unknown) => Effect.succeed(accountRows[0])),
    };
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_claude_session",
          runtimeAdapters: [runtimeAdapter],
          credentialCipher: fakeCredentialCipher,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          credentialFiles: [
            {
              path: "$HOME/.claude/.credentials.json",
              contentBase64: Buffer.from(
                claudeCredentialsCopy(claudeCredentialsJson),
                "utf8",
              ).toString("base64"),
              mode: "600",
            },
          ],
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
      // No env injection at all for the session-file shape (empty env is omitted from launch).
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.not.objectContaining({ credentialEnv: expect.anything() }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
      // The launch-time injection shape is persisted on the runtime instance row so a refreshed
      // copy is pushed only where THIS workspace was actually seeded with a file.
      expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          launchCredentialInjections: [
            {
              provider: "claude",
              connectedAccountId: "cacc_claude_session",
              injection: "file",
              copy: true,
              login: "subscription",
            },
          ],
        }),
      );
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts, connectedAccounts })));
  });

  it.effect(
    "writes a credentialsHome launch's logins into the home and records it as the owner's",
    () => {
      const home = { path: "/home/m4lice000", uid: 40001, gid: 40000 };
      const base = createWorkspaceBuildSpec({
        osFamily: "nix",
        credentialRefs: [
          { provider: "claude", ref: "connected-account:cacc_claude" },
          { provider: "github", ref: "connected-account:cacc_github" },
          { provider: "codex", ref: "connected-account:cacc_codex_key" },
        ],
      });
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_credentials_home",
            runId: "run_credentials_home",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: { ...base, runtime: { ...base.runtime, credentialsHome: home } },
          }),
      });
      const attempts = {
        ...workspaceAttemptRepoStub(),
        getAttemptById: vi.fn((_id: string) =>
          Effect.succeed(attemptRow({ ownerUserId: "usr_alice" })),
        ),
      };
      // The home is recorded before the instance reads `ready`, when nobody can act on it yet.
      const homes = makeInMemoryCredentialHomes(() => [], { accounts: () => accountRows });
      let recordedAtReady: number | undefined;
      const runtimeInstances = {
        ...workspaceRuntimeInstanceRepoStub(),
        upsertRuntimeInstance: vi.fn((input: UpsertWorkspaceRuntimeInstanceInput) => {
          if (input.status === "ready") recordedAtReady = homes.rows.size;
          return Effect.succeed(runtimeInstanceRow({ runId: input.runId }));
        }),
      };
      const accountRows = [
        connectedAccountStub({
          id: "cacc_claude",
          provider: "claude",
          payload: { token: "sk-ant-oat01-alice" },
        }),
        {
          ...connectedAccountStub({
            id: "cacc_github",
            provider: "github",
            payload: { token: "gho_alice" },
          }),
          kind: "gh-cli-token",
        },
        {
          ...connectedAccountStub({
            id: "cacc_codex_key",
            provider: "codex",
            payload: { apiKey: CODEX_KEY },
          }),
          kind: "api-key",
        },
      ];
      const connectedAccounts = {
        getById: vi.fn((id: string) =>
          Effect.succeed(accountRows.find((account) => account.id === id)),
        ),
        updateSyncState: vi.fn((_input: unknown) => Effect.succeed(accountRows[0])),
      };
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async () => ({
          adapter: "docker" as const,
          resourceId: "resource_123",
          reference: "sealant-resource",
          status: "ready" as const,
        })),
      });

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_credentials_home",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        );

        // Every login is a file in the home, owned by its owner, all in one write (one exec);
        // nothing rides the environment.
        const generation = homes.rows.get("run_credentials_home /home/m4lice000")?.generation;
        expect(runtimeAdapter.launch).toHaveBeenCalledWith(
          expect.objectContaining({
            credentialFiles: [
              {
                path: "/home/m4lice000",
                contentBase64: homeScriptStdin([
                  claudeSetupTokenCredentials("sk-ant-oat01-alice"),
                  'github.com:\n    oauth_token: "gho_alice"\n    git_protocol: https\n',
                  JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: CODEX_KEY }),
                ]),
                mode: "600",
                home: {
                  uid: 40001,
                  gid: 40000,
                  generation,
                  providers: ["claude", "github", "codex"],
                },
              },
            ],
          }),
          expect.anything(),
        );
        expect(runtimeAdapter.launch).toHaveBeenCalledWith(
          expect.not.objectContaining({ credentialEnv: expect.anything() }),
          expect.anything(),
        );
        expect(recordedAtReady).toBe(1);
        // The hold is the run's: a second delivery of this launch writes under it again.
        expect(generation).toBe(launchHomeGeneration("run_credentials_home"));
        // The home is the owner's, as a put would hold it: refreshes reach it through the record.
        expect(homes.rows.get("run_credentials_home /home/m4lice000")).toMatchObject({
          onBehalfOfUserId: "usr_alice",
          releasing: false,
        });
        expect(
          [...homes.placementRows.values()].map(
            ({ provider, accountId, revision, path, login, state }) => ({
              provider,
              accountId,
              revision,
              path,
              login,
              state,
            }),
          ),
        ).toEqual([
          {
            provider: "claude",
            accountId: "cacc_claude",
            revision: 1,
            path: "/home/m4lice000/.claude/.credentials.json",
            login: { kind: "subscription" },
            state: "ready",
          },
          {
            provider: "github",
            accountId: "cacc_github",
            revision: 1,
            path: "/home/m4lice000/.config/gh/hosts.yml",
            login: { kind: "subscription" },
            state: "ready",
          },
          {
            provider: "codex",
            accountId: "cacc_codex_key",
            revision: 1,
            path: "/home/m4lice000/.codex/auth.json",
            login: { kind: "api-key", suffix: CODEX_KEY.slice(-4) },
            state: "ready",
          },
        ]);
      }).pipe(
        Effect.provide(
          provideRepos({
            jobs,
            runtimeInstances,
            attempts,
            connectedAccounts,
            credentialHomes: homes,
          }),
        ),
      );
    },
  );

  it.effect("leaves a credentialsHome a launch wrote no login into free for the first put", () => {
    const home = { path: "/home/m4lice000", uid: 40001, gid: 40000 };
    const base = createWorkspaceBuildSpec({ osFamily: "nix", credentialRefs: [] });
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_empty_home",
          runId: "run_empty_home",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: { ...base, runtime: { ...base.runtime, credentialsHome: home } },
        }),
    });
    const attempts = {
      ...workspaceAttemptRepoStub(),
      getAttemptById: vi.fn((_id: string) =>
        Effect.succeed(attemptRow({ ownerUserId: "usr_alice" })),
      ),
    };
    const runtimeAdapter = createRuntimeAdapterStub("docker", {
      launch: vi.fn(async () => ({
        adapter: "docker" as const,
        resourceId: "resource_123",
        reference: "sealant-resource",
        status: "ready" as const,
      })),
    });
    const homes = makeInMemoryCredentialHomes(() => []);
    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_empty_home",
          runtimeAdapters: [runtimeAdapter],
          credentialCipher: fakeCredentialCipher,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );
      // No take ran, so no hold is recorded: the launcher's first put takes the home.
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.not.objectContaining({ credentialFiles: expect.anything() }),
        expect.anything(),
      );
      expect(homes.rows.size).toBe(0);
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances: workspaceRuntimeInstanceRepoStub(),
          attempts,
          connectedAccounts: {},
          credentialHomes: homes,
        }),
      ),
    );
  });

  it.effect("fails the launch when refs are present but no credentials key is configured", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_no_credentials_key",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            osFamily: "nix",
            credentialRefs: [{ provider: "claude", ref: "connected-account:cacc_claude" }],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      // No credentialCipher option -> the resolver must fail the job visibly.
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_no_credentials_key",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(WorkspaceBuildJobProcessingError);
      expect(error.errorCode).toBe("credentials-key-unconfigured");
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
      // Phase B failure: the image build stays succeeded.
      expect(jobs.markJobSucceeded).toHaveBeenCalledTimes(1);
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("mints GitHub installation token auth right before runtime launch", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_github_runtime_auth",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/sealant-ops/core.git",
            authRef: "github-installation-repository:gh_installation_repo_1",
            osFamily: "nix",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const gitHubSourceIntegration = githubSourceIntegrationStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_github_runtime_auth",
          runtimeAdapters: [runtimeAdapter],
          gitHubSourceIntegration,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(gitHubSourceIntegration.createInstallationAccessToken).toHaveBeenCalledWith("1001");
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCloneAuth: {
            type: "http-token",
            username: "x-access-token",
            token: "github-installation-token",
          },
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("injects dotfiles GitHub token env for runtime-applied config repos", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_dotfiles_runtime_auth",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/example/repo.git",
            osFamily: "nix",
            inputSources: [
              {
                id: "dotfiles",
                kind: "git",
                purpose: "dotfiles",
                provider: "github",
                url: "https://github.com/sealant-ops/core.git",
                ref: "main",
                authRef: "github-installation-repository:gh_installation_repo_1",
              },
            ],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const gitHubSourceIntegration = githubSourceIntegrationStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_dotfiles_runtime_auth",
          runtimeAdapters: [runtimeAdapter],
          gitHubSourceIntegration,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(gitHubSourceIntegration.createInstallationAccessToken).toHaveBeenCalledWith("1001");
      // Resolved tokens ride the TRANSIENT platformEnv launch field, never a blueprint env map:
      // the blueprint is the persisted restart source and must stay free of resolved secrets.
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          platformEnv: {
            SEALANT_DOTFILES_HTTP_USERNAME: "x-access-token",
            SEALANT_DOTFILES_HTTP_TOKEN: "github-installation-token",
          },
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          blueprint: expect.objectContaining({
            runtime: expect.objectContaining({
              env: expect.not.objectContaining({
                SEALANT_DOTFILES_HTTP_TOKEN: expect.anything(),
              }),
            }),
          }),
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("launches inside the build's span, as its launch, beneath the caller's span", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_traced",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    // The span current when the adapter's launch starts: the one the daemon's boot continues.
    let launching: Tracer.AnySpan | undefined;
    const runtimeAdapter = createRuntimeAdapterStub("docker", {
      launch: vi.fn(async () => {
        const fiber = Fiber.getCurrent();
        launching =
          fiber === undefined
            ? undefined
            : Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
        return {
          adapter: "docker" as const,
          resourceId: "resource_123",
          reference: "sealant-resource",
          status: "running" as const,
        };
      }),
    });

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_traced",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.withSpan("sealant.job.process"));

      const build = parentOfSpan(launching);
      const delivery = parentOfSpan(build);
      expect([launching, build, delivery].map(spanName)).toEqual([
        "sealant.workspace.launch",
        "sealant.workspace.build",
        "sealant.job.process",
      ]);
      expect(launching?.traceId).toBe(delivery?.traceId);
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances: workspaceRuntimeInstanceRepoStub(),
          attempts: workspaceAttemptRepoStub(),
          installations: githubInstallationRepoStub(),
          installationRepositories: githubInstallationRepositoryCacheStub(),
        }),
      ),
    );
  });

  it.effect(
    "records the launch's span on its runtime instance row, for later work to link to",
    () => {
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_launch_trace",
            runId: "run_launch_trace",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
          }),
      });
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      let launching: Tracer.AnySpan | undefined;
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async () => {
          const fiber = Fiber.getCurrent();
          launching =
            fiber === undefined
              ? undefined
              : Context.getOrUndefined(fiber.context, Tracer.ParentSpan);
          return {
            adapter: "docker" as const,
            resourceId: "resource_123",
            reference: "sealant-resource",
            status: "running" as const,
          };
        }),
      });
      // A tracer that exports (not Effect's native one): only an exported span is recorded.
      const exporting = Tracer.make({ span: (options) => new Tracer.NativeSpan(options) });

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_launch_trace",
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ).pipe(Effect.withSpan("sealant.job.process"), Effect.withTracer(exporting));

        const [first] = runtimeInstances.upsertRuntimeInstance.mock.calls.map(([input]) => input);
        expect(spanName(launching)).toBe("sealant.workspace.launch");
        expect(first).toMatchObject({
          status: "pending",
          launchTrace: {
            traceparent: `00-${launching?.traceId ?? ""}-${launching?.spanId ?? ""}-01`,
          },
        });
      }).pipe(
        Effect.provide(
          provideRepos({
            jobs,
            runtimeInstances,
            attempts: workspaceAttemptRepoStub(),
            installations: githubInstallationRepoStub(),
            installationRepositories: githubInstallationRepositoryCacheStub(),
          }),
        ),
      );
    },
  );

  it.effect("hands the adapter the caller userEnv unchanged through the job payload parse", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_user_env",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            osFamily: "nix",
            userEnv: { APP_MODE: "review", EMPTY_VALUE: "" },
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_user_env",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          blueprint: expect.objectContaining({
            runtime: expect.objectContaining({
              userEnv: { APP_MODE: "review", EMPTY_VALUE: "" },
            }),
          }),
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect(
    "unseals secretEnv, stages a 0600 boot file, removes it at readiness, clears the row",
    () => {
      const secretEnv = { DATABASE_URL: "postgres://u:hunter2@h/db", STRIPE_API_KEY: "sk_live_x" };
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_secret_env",
            runId: "run_secret_env",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
            secretEnvSealed: `sealed:${JSON.stringify(secretEnv)}`,
          }),
      });
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const installations = githubInstallationRepoStub();
      const installationRepositories = githubInstallationRepositoryCacheStub();
      let stagedContents: string | undefined;
      let stagedMode: number | undefined;
      let stagedFileWhileLaunching: string | undefined;
      let launchedBlueprintJson: string | undefined;
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async (input) => {
          launchedBlueprintJson = JSON.stringify(input.blueprint);
          // The file must exist, 0600, with exactly the unsealed map, WHILE the launch runs.
          const dir = input.secretEnvDir;
          if (dir !== undefined) {
            stagedFileWhileLaunching = join(dir, "env.json");
            stagedContents = await readFile(stagedFileWhileLaunching, "utf8");
            stagedMode = (await stat(stagedFileWhileLaunching)).mode & 0o777;
          }
          return {
            adapter: "docker" as const,
            resourceId: "resource_secret",
            reference: "sealant-secret",
            status: "ready" as const,
          };
        }),
      });

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_secret_env",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        );

        expect(runtimeAdapter.launch).toHaveBeenCalledWith(
          expect.objectContaining({
            secretEnvDir: expect.stringContaining("sealant-secret-env-run_secret_env"),
          }),
          // The launch hooks (onReady records the executor at readiness).
          expect.anything(),
        );
        expect(stagedContents).toBe(JSON.stringify(secretEnv));
        expect(stagedMode).toBe(0o600);
        // Ready => the daemon consumed it; the host copy is gone.
        expect(stagedFileWhileLaunching).toBeDefined();
        expect(existsSync(stagedFileWhileLaunching ?? "")).toBe(false);
        // And the sealed row is cleared once the launch phase settles.
        expect(jobs.clearSecretEnv).toHaveBeenCalledWith("job_secret_env");
        // The blueprint handed to the adapter never carries the secrets.
        expect(launchedBlueprintJson).toBeDefined();
        expect(launchedBlueprintJson).not.toContain("hunter2");
      }).pipe(
        Effect.provide(
          provideRepos({
            jobs,
            runtimeInstances,
            attempts,
            installations,
            installationRepositories,
          }),
        ),
      );
    },
  );

  it.effect("fails the launch loudly when a sealed secretEnv arrives without a cipher", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_secret_env_no_cipher",
          runId: "run_secret_env_no_cipher",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
          secretEnvSealed: "sealed:{}",
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_secret_env_no_cipher",
            runtimeAdapters: [runtimeAdapter],
            // No credentialCipher option -> misconfiguration, not a silent launch without secrets.
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
      // Even a failed launch phase clears the sealed row.
      expect(jobs.clearSecretEnv).toHaveBeenCalledWith("job_secret_env_no_cipher");
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("rejects a sealed secretEnv that fails the policy at the last hop", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_secret_env_bad",
          runId: "run_secret_env_bad",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
          secretEnvSealed: `sealed:${JSON.stringify({ GITHUB_TOKEN: "ghp_smuggled" })}`,
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_secret_env_bad",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("GITHUB_TOKEN");
        expect(String(result.failure)).not.toContain("ghp_smuggled");
      }
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  describe("the control scope the create named (SLNT-1332)", () => {
    const planHash = "e".repeat(64);
    const launchWith = (reusedPlan: boolean) => {
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_scope",
            runId: "run_scope",
            registryId: "local-zot",
            requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
          }),
        // A plan published before: the launch reuses its image and builds nothing.
        ...(reusedPlan
          ? {
              getLatestSucceededJobByPlanHash: () =>
                buildJobRow({
                  id: "job_prior",
                  status: "succeeded",
                  registryId: "local-zot",
                  repository: "session-aaaa",
                  tag: "sdk-11111111",
                  resultPayload: {
                    ...createCompileResult({ id: "fedora" }),
                    metadata: { notes: [], planHash },
                  },
                  publishedReference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
                  publishedDigestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
                  publishedDigest: "sha256:prior",
                }),
            }
          : {}),
      });
      const attempts = {
        ...workspaceAttemptRepoStub(),
        getAttemptById: vi.fn((_id: string) =>
          Effect.succeed(attemptRow({ id: "run_scope", controlScope: "mend-exec-1" })),
        ),
      };
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const compileWorkspaceSpec = vi.fn(async () => createCompileResult({ id: "fedora" }));
      const runtimeAdapter = {
        ...createRuntimeAdapterStub("docker"),
        // A runtime whose executors mount a control scope: the one that may take the launch.
        hasControlScopes: true,
      };
      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_scope",
            compileWorkspaceSpec,
            planWorkspaceSpec: vi.fn(() => ({
              osFamily: "fedora" as const,
              platform: "linux/amd64" as const,
              imagePlan: plannedImage,
              containerfile: "FROM fedora:41",
              planHash,
            })),
            // The reused image is still where its plan published it.
            registryClient: fakeService<RegistryClient>({
              ...successRegistryClient(),
              headManifest: vi.fn(async () => "sha256:prior"),
            }),
            runtimeAdapters: [runtimeAdapter],
          }),
        );
        expect(compileWorkspaceSpec).toHaveBeenCalledTimes(reusedPlan ? 0 : 1);
        expect(runtimeAdapter.launch).toHaveBeenCalledWith(
          expect.objectContaining({ runId: "run_scope", controlScope: "mend-exec-1" }),
          expect.anything(),
        );
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    };

    it.effect("reaches the launch of a fresh build", () => launchWith(false));
    it.effect("reaches the launch of a reused plan, whose image is not built again", () =>
      launchWith(true),
    );
  });

  describe("a capture launch that fails after its executor became ready", () => {
    const captureJob = (id: string) =>
      workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id,
            runId: `run_${id}`,
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: {
              ...createWorkspaceBuildSpec({ osFamily: "nix" }),
              sources: {
                workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
                inputs: [],
                mounts: [],
              },
            },
            secretEnvSealed: SEALED_CAPTURE_TOKEN,
          }),
      });
    const identity = {
      adapter: "docker" as const,
      resourceId: "container-retained",
      reference: "sealant-retained",
      endpoint: "unix:///run/sealant/sockets/retained/control.sock",
    };

    it.effect(
      "records the source kind, the executor's identity at readiness, and a retained failure",
      () => {
        const jobs = captureJob("job_retained");
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = workspaceRuntimeInstanceRepoStub();
        const runtimeAdapter = createRuntimeAdapterStub("docker", {
          launch: vi.fn(async (_input, hooks) => {
            await callHook(hooks?.onReady, identity);
            throw new LaunchRetainedError(identity, new Error("credential file write failed"));
          }),
        });

        return Effect.gen(function* () {
          const error = yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_retained",
              credentialCipher: fakeCredentialCipher,
              runtimeAdapters: [runtimeAdapter],
              compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            }),
          ).pipe(Effect.flip);

          expect(error.errorCode).toBe(LAUNCH_RETAINED_ERROR_CODE);
          const writes = runtimeInstances.upsertRuntimeInstance.mock.calls.map(([input]) => input);
          expect(writes).toEqual([
            {
              runId: "run_job_retained",
              status: "pending",
              adapter: "docker",
              publication: expect.objectContaining({ kind: "oci" }),
              sourceKind: "capture",
              launchOwner: expect.stringMatching(/^worker-test:job_retained:/),
              // The launch's own lease (2 min), not the build job's: a worker lost mid-launch
              // leaves an executor that is adopted within minutes (e2e 5: the job lease is 15).
              launchLeaseMs: DEFAULT_LAUNCH_LEASE_MS,
              // No image plan here: the daemon's build, and so its recovery boot, is unknown.
              daemonRecoveryBoot: null,
            },
            expect.objectContaining({
              status: "pending",
              ...identity,
              sourceKind: "capture",
              fenceLaunchOwner: expect.stringMatching(/^worker-test:job_retained:/),
            }),
            expect.objectContaining({
              runId: "run_job_retained",
              status: "failed",
              errorCode: LAUNCH_RETAINED_ERROR_CODE,
              ...identity,
            }),
          ]);
          // Still running: no finish instant on the retained row.
          expect(writes[2]).not.toHaveProperty("finishedAt");
          expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_job_retained" });
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      },
    );

    it.effect("records an executor kept when the launch dies after it became ready", () => {
      const jobs = captureJob("job_died");
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      // The write recording it ready dies (a query behind an `orDie`), after the pending write and
      // the one at readiness; the failed write after it lands.
      let writes = 0;
      runtimeInstances.upsertRuntimeInstance.mockImplementation(() =>
        ++writes === 3
          ? Effect.die(new Error("connection reset"))
          : Effect.succeed(runtimeInstanceRow()),
      );
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async (_input, hooks) => {
          await callHook(hooks?.onReady, identity);
          return { ...identity, status: "ready" as const };
        }),
      });

      return Effect.gen(function* () {
        const exit = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_died",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ).pipe(Effect.exit);

        expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
        const recorded = runtimeInstances.upsertRuntimeInstance.mock.calls.map(([input]) => input);
        expect(recorded.at(-1)).toEqual(
          expect.objectContaining({
            runId: "run_job_died",
            status: "failed",
            errorCode: LAUNCH_RETAINED_ERROR_CODE,
            ...identity,
          }),
        );
        expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_job_died" });
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    });

    it.effect(
      "tells whoever stops retained launches once the executor is kept and its record written, and only then",
      () => {
        const jobs = captureJob("job_told");
        const attempts = workspaceAttemptRepoStub();
        const order: string[] = [];
        const runtimeInstances = {
          ...workspaceRuntimeInstanceRepoStub(),
          upsertRuntimeInstance: vi.fn((input: UpsertWorkspaceRuntimeInstanceInput) =>
            Effect.sync(() => {
              order.push(`row:${input.status}`);
              return runtimeInstanceRow({ runId: input.runId });
            }),
          ),
        };
        attempts.markAttemptFailed.mockImplementation(() =>
          Effect.sync(() => {
            order.push("attempt:failed");
            return null;
          }),
        );
        const onLaunchRetained = vi.fn((runId: string, adapter: string) => {
          order.push(`told:${runId}:${adapter}`);
        });
        const runtimeAdapter = createRuntimeAdapterStub("docker", {
          launch: vi.fn(async (_input, hooks) => {
            await callHook(hooks?.onStarted, identity);
            throw new LaunchRetainedError(identity, new Error("readiness timed out"));
          }),
        });

        return Effect.gen(function* () {
          const error = yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_told",
              credentialCipher: fakeCredentialCipher,
              runtimeAdapters: [runtimeAdapter],
              compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
              onLaunchRetained,
            }),
          ).pipe(Effect.flip);

          expect(error.errorCode).toBe(LAUNCH_RETAINED_ERROR_CODE);
          expect(onLaunchRetained).toHaveBeenCalledTimes(1);
          expect(onLaunchRetained).toHaveBeenCalledWith("run_job_told", "docker");
          // After the failed row and the attempt: what it starts finds the launch recorded.
          expect(order.slice(-3)).toEqual([
            "row:failed",
            "attempt:failed",
            "told:run_job_told:docker",
          ]);
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      },
    );

    it.effect("tells nobody of a launch that failed with no executor to keep", () => {
      const jobs = captureJob("job_nothing_kept");
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const onLaunchRetained = vi.fn();
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async () => {
          throw new Error("the runtime refused to create the executor");
        }),
      });

      return Effect.gen(function* () {
        const error = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_nothing_kept",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            onLaunchRetained,
          }),
        ).pipe(Effect.flip);

        expect(error.errorCode).not.toBe(LAUNCH_RETAINED_ERROR_CODE);
        expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_job_nothing_kept" });
        expect(onLaunchRetained).not.toHaveBeenCalled();
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    });

    it.effect("keeps the launch's own failure when the one it tells throws", () => {
      const jobs = captureJob("job_told_throws");
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: vi.fn(async () => {
          throw new LaunchRetainedError(identity, new Error("credential file write failed"));
        }),
      });

      return Effect.gen(function* () {
        const error = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_told_throws",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            onLaunchRetained: () => {
              throw new Error("the stop could not be started");
            },
          }),
        ).pipe(Effect.flip);

        expect(error.errorCode).toBe(LAUNCH_RETAINED_ERROR_CODE);
        expect(error.message).toContain("credential file write failed");
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    });

    it.effect(
      "records a launched capture executor retained when its ready row cannot be written",
      () => {
        const jobs = captureJob("job_unrecorded");
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = {
          upsertRuntimeInstance: vi.fn((input: UpsertWorkspaceRuntimeInstanceInput) =>
            input.status === "ready"
              ? Effect.fail(
                  new WorkspaceRuntimeInstanceRepoUnexpectedError({
                    operation: "upsertRuntimeInstance",
                    message: "connection terminated",
                    cause: new Error("connection terminated"),
                  }),
                )
              : Effect.succeed(runtimeInstanceRow({ runId: input.runId })),
          ),
          renewLaunchLease: vi.fn(() => Effect.succeed(true)),
        };
        const runtimeAdapter = createRuntimeAdapterStub("docker", {
          launch: vi.fn(async () => ({ ...identity, status: "ready" as const })),
        });

        return Effect.gen(function* () {
          const error = yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_unrecorded",
              credentialCipher: fakeCredentialCipher,
              runtimeAdapters: [runtimeAdapter],
              compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            }),
          ).pipe(Effect.flip);

          expect(error.errorCode).toBe(LAUNCH_RETAINED_ERROR_CODE);
          expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenLastCalledWith(
            expect.objectContaining({
              status: "failed",
              errorCode: LAUNCH_RETAINED_ERROR_CODE,
              resourceId: "container-retained",
            }),
          );
          // oxlint-disable-next-line typescript/unbound-method -- a vi.fn stub, read to assert on its calls; nothing binds this.
          expect(runtimeAdapter.stop).not.toHaveBeenCalled();
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      },
    );
  });

  it.effect("passes the platform-owned capture token through the sealed channel", () => {
    // The control plane seals SEALANT_CAPTURE_TOKEN beside the caller's map (sealantd ADR-0015);
    // the caller policy still governs the caller's entries, and the token reaches the boot file.
    const sealed = { MEND_SESSION_TOKEN: "mst_1", SEALANT_CAPTURE_TOKEN: "mst_1" };
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_capture_token",
          runId: "run_capture_token",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: {
            ...createWorkspaceBuildSpec({ osFamily: "nix" }),
            sources: {
              workspace: {
                kind: "capture",
                endpoint: "https://mend.example.com/session/s1",
                harnessHome: "/workspace/harness-home",
              },
              inputs: [],
              mounts: [],
            },
          },
          secretEnvSealed: `sealed:${JSON.stringify(sealed)}`,
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    let stagedContents: string | undefined;
    const storedTokens: Array<{ runId: string; sealed: string }> = [];
    const runtimeAdapter = createRuntimeAdapterStub("docker", {
      launch: vi.fn(async (input) => {
        expect(input.blueprint.sources.workspace).toEqual({
          kind: "capture",
          endpoint: "https://mend.example.com/session/s1",
          harnessHome: "/workspace/harness-home",
        });
        if (input.secretEnvDir !== undefined) {
          stagedContents = await readFile(join(input.secretEnvDir, "env.json"), "utf8");
        }
        return {
          adapter: "docker" as const,
          resourceId: "resource_capture",
          reference: "sealant-capture",
          status: "ready" as const,
        };
      }),
    });

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_capture_token",
          runtimeAdapters: [runtimeAdapter],
          credentialCipher: fakeCredentialCipher,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );
      expect(stagedContents).toBeDefined();
      expect(JSON.parse(stagedContents ?? "{}")).toEqual(sealed);
      // Only the capture token is kept, sealed, for a later recovery of this executor.
      expect(storedTokens).toEqual([
        {
          runId: "run_capture_token",
          sealed: `sealed:${JSON.stringify({ SEALANT_CAPTURE_TOKEN: "mst_1" })}`,
        },
      ]);
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances,
          attempts,
          installations,
          installationRepositories,
          captureDrains: {
            storeCaptureToken: (input: { runId: string; sealed: string }) =>
              Effect.sync(() => {
                storedTokens.push(input);
              }),
          },
        }),
      ),
    );
  });

  describe("a per-person launch: a capture source with an owner map", () => {
    const ownerMap = {
      gid: 40000,
      worktreeUid: 40012,
      people: [{ id: "acct_a", uid: 40012 }],
    };
    const ownerMapJob = (
      withMap = true,
      getLatestSucceededJobByPlanHash?: () => WorkspaceBuildJob | undefined,
    ) =>
      workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_owner_map",
            runId: "run_owner_map",
            registryId: "local-zot",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: {
              ...createWorkspaceBuildSpec({ osFamily: "nix" }),
              sources: {
                workspace: {
                  kind: "capture",
                  endpoint: "https://mend.example.com/session/s1",
                  worktreeId: "wt_1",
                  harnessHome: "/workspace/harness-home",
                  ...(withMap ? { ownerMap } : {}),
                },
                inputs: [],
                mounts: [],
              },
            },
            secretEnvSealed: SEALED_CAPTURE_TOKEN,
          }),
        ...(getLatestSucceededJobByPlanHash === undefined
          ? {}
          : { getLatestSucceededJobByPlanHash }),
      });
    const probed = (supports: readonly string[] | undefined): WorkspaceBuild => ({
      ...createCompileResult({ id: "nix" }),
      metadata: {
        notes: [],
        ...(supports === undefined ? {} : { imageProbe: probeOf(supports) }),
      },
    });

    for (const [name, build, code] of [
      [
        "an image whose sealantd does not report restore.owner_map",
        probed(["exec.user"]),
        "owner-map-unsupported",
      ],
      ["an image built before the probe", probed(undefined), "owner-map-unverified"],
    ] as const) {
      it.effect(`is refused on ${name}, before anything starts`, () => {
        const jobs = ownerMapJob();
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = workspaceRuntimeInstanceRepoStub();
        const runtimeAdapter = createRuntimeAdapterStub("docker");
        const stager = {
          stage: vi.fn(async () => ({})),
          removeSecretEnv: vi.fn(async () => undefined),
          removeAll: vi.fn(async () => undefined),
        };

        return Effect.gen(function* () {
          const error = yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_owner_map",
              runtimeAdapters: [runtimeAdapter],
              credentialCipher: fakeCredentialCipher,
              compileWorkspaceSpec: vi.fn(async () => build),
              launchMaterialStager: stager,
            }),
          ).pipe(Effect.flip);

          expect(error.errorCode).toBe(code);
          expect(error.message).toContain("Nothing ran");
          expect(stager.stage).not.toHaveBeenCalled();
          expect(runtimeAdapter.launch).not.toHaveBeenCalled();
          expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenCalledWith(
            expect.objectContaining({
              runId: "run_owner_map",
              status: "failed",
              errorCode: code,
            }),
          );
          expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_owner_map" });
          // The build itself succeeded: only the launch was refused.
          expect(jobs.markJobFailed).not.toHaveBeenCalled();
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      });
    }

    it.effect("launches on an image that reports it, the map in the adapter's blueprint", () => {
      const jobs = ownerMapJob();
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const runtimeAdapter = createRuntimeAdapterStub("docker");

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_owner_map",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () =>
              probed(["dotfiles.user", "exec.user", "restore.owner_map"]),
            ),
          }),
        );
        expect(runtimeAdapter.launch).toHaveBeenCalledOnce();
        const launched = vi.mocked(runtimeAdapter.launch).mock.calls[0]?.[0];
        const source = launched?.blueprint.sources.workspace;
        expect(source?.kind === "capture" ? source.ownerMap : undefined).toEqual(ownerMap);
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    });

    for (const [name, withMap, rebuilds] of [
      ["builds again where its builder cannot read the probe back", true, true],
      ["without one reuses it as before", false, false],
    ] as const) {
      it.effect(`on a published plan whose build recorded no probe, a launch ${name}`, () => {
        const jobs = ownerMapJob(withMap, () =>
          buildJobRow({
            id: "job_prior",
            status: "succeeded",
            registryId: "local-zot",
            repository: "session-aaaa",
            tag: "sdk-11111111",
            resultPayload: probed(undefined),
            publishedReference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
            publishedDigestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
            publishedDigest: "sha256:prior",
          }),
        );
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = workspaceRuntimeInstanceRepoStub();
        const runtimeAdapter = createRuntimeAdapterStub("docker");
        const compileWorkspaceSpec = vi.fn(async () =>
          probed(["dotfiles.user", "exec.user", "restore.owner_map"]),
        );

        return Effect.gen(function* () {
          yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_owner_map",
              runtimeAdapters: [runtimeAdapter],
              credentialCipher: fakeCredentialCipher,
              compileWorkspaceSpec,
              planWorkspaceSpec: () => ({
                osFamily: "nix" as const,
                platform: "linux/amd64" as const,
                imagePlan: plannedImage,
                containerfile: "FROM nixos/nix",
                planHash: "d".repeat(64),
              }),
              registryClient: {
                ...successRegistryClient(),
                headManifest: vi.fn(async () => "sha256:prior"),
              },
            }),
          );
          expect(compileWorkspaceSpec).toHaveBeenCalledTimes(rebuilds ? 1 : 0);
          expect(runtimeAdapter.launch).toHaveBeenCalledOnce();
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      });
    }

    const readBack = probeOf(["dotfiles.user", "exec.user", "restore.owner_map"]);
    const unreadNote =
      "The image probe could not be read back from 127.0.0.1:5000/session-aaaa@sha256:prior: Job build-x-probe-0a1b2c3d failed: ErrImagePull";
    for (const [name, read, expected] of [
      [
        "reuses it with the probe its builder reads back from the image",
        async () => ({ kind: "read" as const, probe: readBack }),
        { probe: readBack },
      ],
      [
        "reuses it when the read fails, and is refused as owner-map-unverified",
        async () => ({ kind: "unread" as const, note: unreadNote }),
        { note: unreadNote },
      ],
      [
        "reuses it when the read rejects, and is refused as owner-map-unverified",
        async () => {
          throw new Error("connect ECONNREFUSED 10.96.0.1:443");
        },
        {
          note: "The image probe could not be read back from 127.0.0.1:5000/session-aaaa@sha256:prior: connect ECONNREFUSED 10.96.0.1:443",
        },
      ],
    ] satisfies ReadonlyArray<
      readonly [
        string,
        NonNullable<WorkspaceImageBuilder["readProbe"]>,
        { readonly probe: WorkspaceImageProbe } | { readonly note: string },
      ]
    >) {
      it.effect(`on a published plan whose build recorded no probe, a launch ${name}`, () => {
        const jobs = ownerMapJob(true, () =>
          buildJobRow({
            id: "job_prior",
            status: "succeeded",
            registryId: "local-zot",
            repository: "session-aaaa",
            tag: "sdk-11111111",
            resultPayload: probed(undefined),
            publishedReference: "127.0.0.1:5000/session-aaaa:sdk-11111111",
            publishedDigestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
            publishedDigest: "sha256:prior",
          }),
        );
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = workspaceRuntimeInstanceRepoStub();
        const runtimeAdapter = createRuntimeAdapterStub("docker");
        const registryClient = fakeService<RegistryClient>({
          ...successRegistryClient(),
          headManifest: vi.fn(async () => "sha256:prior"),
        });
        const compileWorkspaceSpec = vi.fn(async () => probed(undefined));
        const readProbe = vi.fn(read);
        const imageBuilder: WorkspaceImageBuilder = {
          ...createDockerWorkspaceImageBuilder({
            platform: "linux/amd64",
            registryClient,
            compileWorkspaceSpec,
            planWorkspaceSpec: () => ({
              osFamily: "nix" as const,
              platform: "linux/amd64" as const,
              imagePlan: plannedImage,
              containerfile: "FROM nixos/nix",
              planHash: "d".repeat(64),
            }),
          }),
          readProbe,
        };

        return Effect.gen(function* () {
          const exit = yield* processWorkspaceBuildJobEffect(
            baseOptions({
              jobId: "job_owner_map",
              runtimeAdapters: [runtimeAdapter],
              credentialCipher: fakeCredentialCipher,
              imageBuilder,
              registryClient,
            }),
          ).pipe(Effect.exit);

          expect(compileWorkspaceSpec).not.toHaveBeenCalled();
          expect(readProbe).toHaveBeenCalledWith(
            expect.objectContaining({
              image: expect.objectContaining({
                digestReference: "127.0.0.1:5000/session-aaaa@sha256:prior",
              }),
            }),
          );
          expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
            expect.objectContaining({
              publication: expect.objectContaining({
                kind: "oci",
                image: expect.objectContaining({ digest: "sha256:prior" }),
              }),
              resultPayload: expect.objectContaining({
                metadata:
                  "probe" in expected
                    ? expect.objectContaining({ imageProbe: expected.probe })
                    : expect.not.objectContaining({ imageProbe: expect.anything() }),
              }),
            }),
          );
          if ("probe" in expected) {
            expect(Exit.isSuccess(exit)).toBe(true);
            expect(runtimeAdapter.launch).toHaveBeenCalledOnce();
          } else {
            expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
              expect.objectContaining({
                resultPayload: expect.objectContaining({
                  metadata: expect.objectContaining({
                    notes: expect.arrayContaining([expected.note]),
                  }),
                }),
              }),
            );
            expect(Exit.isFailure(exit) && !Cause.hasDies(exit.cause)).toBe(true);
            expect(runtimeAdapter.launch).not.toHaveBeenCalled();
            expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_owner_map" });
            expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenCalledWith(
              expect.objectContaining({ status: "failed", errorCode: "owner-map-unverified" }),
            );
          }
        }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
      });
    }
  });

  describe("a capture launch whose recovery credential cannot be kept (review 5 #4)", () => {
    const captureTokenJob = () =>
      workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_token_unkept",
            runId: "run_token_unkept",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: {
              ...createWorkspaceBuildSpec({ osFamily: "nix" }),
              sources: {
                workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
                inputs: [],
                mounts: [],
              },
            },
            secretEnvSealed: `sealed:${JSON.stringify({ MEND_SESSION_TOKEN: "mst_1", SEALANT_CAPTURE_TOKEN: "mst_1" })}`,
          }),
      });

    it.effect("is never launched, and its sealed job secret is kept", () => {
      const jobs = captureTokenJob();
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const stager = {
        stage: vi.fn(async () => ({})),
        removeSecretEnv: vi.fn(async () => undefined),
        removeAll: vi.fn(async () => undefined),
      };
      const storeCaptureToken = vi.fn(() =>
        Effect.fail(
          new WorkspaceCaptureDrainRepoUnexpectedError({
            operation: "storeCaptureToken",
            message: "injected transient write failure",
            cause: new Error("injected transient write failure"),
          }),
        ),
      );
      const runtimeAdapter = createRuntimeAdapterStub("docker");

      return Effect.gen(function* () {
        const error = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_token_unkept",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            launchMaterialStager: stager,
            recoveryCredentialRetry: { times: 2, spacingMs: 0 },
          }),
        ).pipe(Effect.flip);

        expect(error.message).toContain("recovery credential could not be kept");
        expect(error.message).toContain("injected transient write failure");
        // Retried before giving up: the first write and two more.
        expect(storeCaptureToken).toHaveBeenCalledTimes(3);
        expect(stager.stage).not.toHaveBeenCalled();
        expect(runtimeAdapter.launch).not.toHaveBeenCalled();
        // The sealed job secret is the only durable copy of the credential: not cleared.
        expect(jobs.clearSecretEnv).not.toHaveBeenCalled();
        expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_token_unkept" });
      }).pipe(
        Effect.provide(
          provideRepos({ jobs, runtimeInstances, attempts, captureDrains: { storeCaptureToken } }),
        ),
      );
    });

    it.effect("launches once a retried write lands", () => {
      const jobs = captureTokenJob();
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      let calls = 0;
      const storeCaptureToken = vi.fn(() =>
        Effect.suspend(() => {
          calls += 1;
          return calls === 1
            ? Effect.fail(
                new WorkspaceCaptureDrainRepoUnexpectedError({
                  operation: "storeCaptureToken",
                  message: "transient",
                  cause: new Error("transient"),
                }),
              )
            : Effect.void;
        }),
      );
      const runtimeAdapter = createRuntimeAdapterStub("docker");

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_token_unkept",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            recoveryCredentialRetry: { times: 2, spacingMs: 0 },
          }),
        );
        expect(storeCaptureToken).toHaveBeenCalledTimes(2);
        expect(runtimeAdapter.launch).toHaveBeenCalledOnce();
        expect(jobs.clearSecretEnv).toHaveBeenCalledWith("job_token_unkept");
      }).pipe(
        Effect.provide(
          provideRepos({ jobs, runtimeInstances, attempts, captureDrains: { storeCaptureToken } }),
        ),
      );
    });

    it.effect("is never launched without a capture token to keep", () => {
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_no_token",
            runId: "run_no_token",
            repository: "sealant/workspaces/demo",
            tag: "opencode",
            requestPayload: {
              ...createWorkspaceBuildSpec({ osFamily: "nix" }),
              sources: {
                workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
                inputs: [],
                mounts: [],
              },
            },
          }),
      });
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const runtimeAdapter = createRuntimeAdapterStub("docker");
      return Effect.gen(function* () {
        const error = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_no_token",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ).pipe(Effect.flip);
        expect(error.message).toContain("carries no capture token");
        expect(runtimeAdapter.launch).not.toHaveBeenCalled();
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    });
  });

  it.effect("still refuses other platform-prefixed names in the sealed channel", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_capture_token_bad",
          runId: "run_capture_token_bad",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
          secretEnvSealed: `sealed:${JSON.stringify({ SEALANT_WORKSPACE_SOURCE: "mount" })}`,
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      const result = yield* Effect.result(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_capture_token_bad",
            runtimeAdapters: [runtimeAdapter],
            credentialCipher: fakeCredentialCipher,
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ),
      );
      expect(Result.isFailure(result)).toBe(true);
      if (Result.isFailure(result)) {
        expect(String(result.failure)).toContain("SEALANT_WORKSPACE_SOURCE");
      }
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("stages dotfiles archives and hands the adapter the staging dir", () => {
    const archiveData = Buffer.from("not-a-real-tarball").toString("base64");
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_dotfiles_archives",
          runId: "run_dotfiles_archives",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/example/repo.git",
            osFamily: "nix",
            dotfilesArchives: [
              { data: archiveData, manager: "copy", bootstrap: false },
              { data: archiveData, bootstrap: true },
            ],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_dotfiles_archives",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.objectContaining({
          dotfilesArchiveDir: expect.stringContaining("sealant-dotfiles-run_dotfiles_archives"),
        }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
      const launchMock = vi.mocked(runtimeAdapter.launch);
      const launchInput = launchMock.mock.calls[0]?.[0];
      const stagedDir = launchInput?.dotfilesArchiveDir;
      expect(stagedDir).toBeDefined();
      if (stagedDir !== undefined) {
        const manifest: unknown = JSON.parse(
          readFileSync(join(stagedDir, "manifest.json"), "utf8"),
        );
        expect(Predicate.isObject(manifest) ? manifest["archives"] : undefined).toEqual([
          { file: "0.tar.gz", manager: "copy", bootstrap: false },
          { file: "1.tar.gz", bootstrap: true },
        ]);
        expect(readFileSync(join(stagedDir, "0.tar.gz")).toString()).toBe("not-a-real-tarball");
        rmSync(stagedDir, { recursive: true, force: true });
      }
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it("stages under the control-socket shared dir inside the compose stack", () => {
    // `docker run -v` resolves on the daemon's host: only the control-socket dir is mounted at
    // the same path in the worker container and on the host, so staging must go through it.
    expect(dotfilesStagingRoot("/run/sealant/sockets")).toBe("/run/sealant/sockets/_dotfiles");
    expect(dotfilesStagingRoot(undefined)).toBe(tmpdir());
  });

  it.effect("removes all staged launch material exactly once when launch fails", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_launch_cleanup",
          runId: "run_launch_cleanup",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker", {
      launch: vi.fn(async () => {
        throw new Error("launch failed");
      }),
    });
    const cleanupEvents: string[] = [];

    return Effect.gen(function* () {
      yield* Effect.result(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_launch_cleanup",
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            launchMaterialStager: {
              stage: async () => ({
                dotfilesArchiveDir: "/staging/dotfiles",
                secretEnvDir: "/staging/secrets",
              }),
              removeSecretEnv: async () => {
                cleanupEvents.push("secret");
              },
              removeAll: async () => {
                cleanupEvents.push("all");
              },
            },
          }),
        ),
      );

      expect(cleanupEvents).toEqual(["all"]);
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("stages nothing when the dotfiles apply is disabled", () => {
    const archiveData = Buffer.from("unused").toString("base64");
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_dotfiles_archives_disabled",
          runId: "run_archives_disabled",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/example/repo.git",
            osFamily: "nix",
            applyDotfiles: false,
            dotfilesArchives: [{ data: archiveData, bootstrap: true }],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_dotfiles_archives_disabled",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.not.objectContaining({ dotfilesArchiveDir: expect.anything() }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("mints no dotfiles token when the apply is disabled", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_dotfiles_disabled",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/example/repo.git",
            osFamily: "nix",
            applyDotfiles: false,
            inputSources: [
              {
                id: "dotfiles",
                kind: "git",
                purpose: "dotfiles",
                provider: "github",
                url: "https://github.com/sealant-ops/core.git",
                ref: "main",
                authRef: "github-installation-repository:gh_installation_repo_1",
              },
            ],
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const gitHubSourceIntegration = githubSourceIntegrationStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_dotfiles_disabled",
          runtimeAdapters: [runtimeAdapter],
          gitHubSourceIntegration,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      // The image carries no SEALANT_DOTFILES_RUNTIME_APPLY when the apply is off, so a minted
      // token would sit unused in the container env — the worker must not create one.
      expect(gitHubSourceIntegration.createInstallationAccessToken).not.toHaveBeenCalled();
      expect(runtimeAdapter.launch).toHaveBeenCalledWith(
        expect.not.objectContaining({ platformEnv: expect.anything() }),
        // The launch hooks (onReady records the executor at readiness).
        expect.anything(),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("uses startup and SSH values from the request spec", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_defaults",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_defaults",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      const launchCall = vi.mocked(runtimeAdapter.launch).mock.calls[0]?.[0];
      expect(launchCall).toBeDefined();

      if (launchCall === undefined) {
        throw new Error("Runtime adapter launch call was not captured.");
      }

      const lifecycle = launchCall.blueprint.lifecycle;
      expect(launchCall.blueprint.access.ssh).toEqual({
        enabled: false,
        listenPort: 2222,
      });
      expect(lifecycle).toMatchObject({
        startup: {
          foreground: {
            kind: "harness",
          },
        },
      });
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("respects explicit startup and SSH settings from spec", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_explicit",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            osFamily: "nix",
            sshEnabled: false,
            startupCommand: "pnpm dev",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_explicit",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      const launchCall = vi.mocked(runtimeAdapter.launch).mock.calls[0]?.[0];
      expect(launchCall).toBeDefined();

      if (launchCall === undefined) {
        throw new Error("Runtime adapter launch call was not captured.");
      }

      const lifecycle = launchCall.blueprint.lifecycle;
      expect(launchCall.blueprint.access.ssh.enabled).toBe(false);
      expect(lifecycle).toMatchObject({
        startup: {
          foreground: {
            kind: "command",
            run: "pnpm dev",
            shell: "bash",
          },
        },
      });
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("claims, compiles, publishes, and marks a job as succeeded", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_123",
          runId: "run_123",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const runtimeAdapter = createRuntimeAdapterStub("docker");

    return Effect.gen(function* () {
      const result = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_123",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      );

      expect(result).toMatchObject({ kind: "oci", image: { digest: "sha256:test" } });
      expect(jobs.claimJobById).toHaveBeenCalledWith({
        id: "job_123",
        workerId: "worker-test",
        leaseDurationMs: 60000,
      });
      expect(jobs.markJobSucceeded).toHaveBeenCalled();
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
      expect(attempts.markAttemptRunning).toHaveBeenCalledWith({ id: "run_123" });
      expect(attempts.markAttemptSucceeded).toHaveBeenCalledWith({ id: "run_123" });
      expect(attempts.markAttemptFailed).not.toHaveBeenCalled();
      expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenCalledTimes(2);
      expect(runtimeAdapter.launch).toHaveBeenCalledTimes(1);
      expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
        expect.objectContaining({
          resultPayload: expect.objectContaining({
            builder: expect.any(Object),
          }),
        }),
      );
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("marks a job as failed when compile or publish throws", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_123",
          runId: "run_123",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();

    return Effect.gen(function* () {
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_123",
          registryClient: fakeService<RegistryClient>({}),
          compileWorkspaceSpec: vi.fn(async () => {
            throw new Error("compile exploded");
          }),
        }),
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(WorkspaceBuildJobProcessingError);
      expect(error.message).toContain("compile exploded");
      expect(jobs.markJobFailed).toHaveBeenCalledWith({
        id: "job_123",
        // Fenced by the claim the build ran under (review 6 #8).
        claim: expect.objectContaining({ workerId: expect.any(String) }),
        errorMessage: "compile exploded",
      });
      expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_123" });
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("marks a job as failed when the build dies, never leaving it claimed", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_123",
          runId: "run_123",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    // A query behind an `orDie` that loses its connection: a defect, not a typed failure.
    jobs.markJobSucceeded.mockImplementation(() => Effect.die(new Error("connection reset")));
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();

    return Effect.gen(function* () {
      const exit = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_123",
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.exit);

      expect(Exit.isFailure(exit) && Cause.hasDies(exit.cause)).toBe(true);
      expect(jobs.markJobFailed).toHaveBeenCalledWith({
        id: "job_123",
        claim: expect.objectContaining({ workerId: expect.any(String) }),
        errorMessage: "The workspace build failed unexpectedly.",
      });
      expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_123" });
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("marks a job as failed when compilation rejects unsupported target OS", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_123",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();

    return Effect.gen(function* () {
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_123",
          registryClient: fakeService<RegistryClient>({}),
          compileWorkspaceSpec: vi.fn(async () => {
            throw Object.assign(
              new Error("No compiler is available for target.os.family 'fedora'."),
              { code: "unsupported-os" },
            );
          }),
        }),
      ).pipe(Effect.flip);

      expect(error.message).toContain("No compiler is available for target.os.family 'fedora'.");
      expect(error.errorCode).toBe("unsupported-os");
      expect(jobs.markJobFailed).toHaveBeenCalledWith({
        id: "job_123",
        claim: expect.objectContaining({ workerId: expect.any(String) }),
        errorCode: "unsupported-os",
        errorMessage: "No compiler is available for target.os.family 'fedora'.",
      });
      expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("fails unavailable selection before building or recording publication success", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_123",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            runtimeFamily: "k8s",
            runtimeMode: "require",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();

    return Effect.gen(function* () {
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_123",
          runtimeAdapters: [createRuntimeAdapterStub("docker")],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.flip);

      expect(error.message).toContain(
        "No runtime adapter is registered for target.runtime.family 'k8s'.",
      );
      expect(jobs.markJobFailed).toHaveBeenCalledOnce();
      expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("fails the launch when the GitHub integration is unavailable", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_no_integration",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/sealant-ops/core.git",
            authRef: "github-installation-repository:gh_installation_repo_1",
            osFamily: "nix",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();

    return Effect.gen(function* () {
      // No gitHubSourceIntegration provided -> resolver must fail, not crash.
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_no_integration",
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(WorkspaceBuildJobProcessingError);
      expect(error.errorCode).toBe("github-integration-unavailable");
      // The image build already succeeded, so the job stays succeeded (failure is in Phase B).
      expect(jobs.markJobSucceeded).toHaveBeenCalledTimes(1);
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.effect("fails the launch when the GitHub installation repository is unavailable", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_unknown_repo",
          runId: null,
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/sealant-ops/core.git",
            authRef: "github-installation-repository:gh_unknown_repo",
            osFamily: "nix",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub();
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const gitHubSourceIntegration = githubSourceIntegrationStub();

    return Effect.gen(function* () {
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_unknown_repo",
          gitHubSourceIntegration,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.flip);

      expect(error.errorCode).toBe("github-installation-repository-unavailable");
      expect(gitHubSourceIntegration.createInstallationAccessToken).not.toHaveBeenCalled();
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });

  it.effect("records a failed runtime instance when the GitHub installation is inactive", () => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_inactive",
          runId: "run_inactive",
          repository: "sealant/workspaces/demo",
          tag: "opencode",
          requestPayload: createWorkspaceBuildSpec({
            url: "https://github.com/sealant-ops/core.git",
            authRef: "github-installation-repository:gh_installation_repo_1",
            osFamily: "nix",
          }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const installations = githubInstallationRepoStub({ status: "suspended" });
    const installationRepositories = githubInstallationRepositoryCacheStub();
    const gitHubSourceIntegration = githubSourceIntegrationStub();

    return Effect.gen(function* () {
      const error = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_inactive",
          gitHubSourceIntegration,
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.flip);

      expect(error.errorCode).toBe("github-installation-inactive");
      expect(gitHubSourceIntegration.createInstallationAccessToken).not.toHaveBeenCalled();
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
      expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_inactive" });
      expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run_inactive",
          status: "failed",
          errorCode: "github-installation-inactive",
        }),
      );
    }).pipe(
      Effect.provide(
        provideRepos({ jobs, runtimeInstances, attempts, installations, installationRepositories }),
      ),
    );
  });
});

describe("a worker lost after its capture executor started (review 3 #6)", () => {
  it.effect("keeps the started executor as a retained launch when the worker is interrupted", () =>
    Effect.gen(function* () {
      // Review 3 #6: the worker was interrupted after `onStarted` recorded the executor; the row
      // stayed `pending` after the job succeeded, outside every preservation sweep.
      const jobs = workspaceBuildJobRepoStub({
        claimJobById: () =>
          buildJobRow({
            id: "job_interrupted",
            runId: "run_interrupted",
            repository: "sealant/workspaces/demo",
            tag: "capture",
            requestPayload: {
              ...createWorkspaceBuildSpec({ osFamily: "nix" }),
              sources: {
                workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
                inputs: [],
                mounts: [],
              },
            },
            secretEnvSealed: SEALED_CAPTURE_TOKEN,
          }),
      });
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      let signalStarted: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        signalStarted = resolve;
      });
      const deadline = new Date(Date.now() + 5_000).toISOString();
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: async (_input, hooks) => {
          await callHook(hooks?.onStarted, {
            adapter: "docker",
            resourceId: "container-live",
            reference: "sealant-live",
            deadline,
          });
          signalStarted?.();
          return new Promise(() => undefined);
        },
      });
      const fiber = Effect.runFork(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_interrupted",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [runtimeAdapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          }),
        ).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts }))),
      );
      yield* Effect.promise(() => started);
      yield* Fiber.interrupt(fiber);

      expect(jobs.markJobSucceeded).toHaveBeenCalledTimes(1);
      expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runId: "run_interrupted",
          status: "failed",
          errorCode: LAUNCH_RETAINED_ERROR_CODE,
          adapter: "docker",
          resourceId: "container-live",
          runtimeDeadlineAt: new Date(deadline),
          releaseLaunch: true,
        }),
      );
      const last = runtimeInstances.upsertRuntimeInstance.mock.calls.at(-1)?.[0];
      // Still running: a retained launch has no finish instant.
      expect(last).not.toHaveProperty("finishedAt");
      expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_interrupted" });
    }),
  );
});

describe("a launch never waits past its runtime's preservation start (review 4 #6)", () => {
  const captureJob = (jobId: string, runId: string) =>
    workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: jobId,
          runId,
          repository: "sealant/workspaces/demo",
          tag: "capture",
          requestPayload: {
            ...createWorkspaceBuildSpec({ osFamily: "nix" }),
            sources: {
              workspace: { kind: "capture", endpoint: "https://mend.example.com/session/s1" },
              inputs: [],
              mounts: [],
            },
          },
          secretEnvSealed: SEALED_CAPTURE_TOKEN,
        }),
    });
  /** An executor that starts (its deadline reported) and whose readiness never comes. */
  const neverReady = (deadline: string) =>
    createRuntimeAdapterStub("docker", {
      launch: async (_input, hooks) => {
        await callHook(hooks?.onStarted, {
          adapter: "docker",
          resourceId: "container-slow",
          reference: "sealant-slow",
          deadline,
        });
        return new Promise(() => undefined);
      },
    });

  // Live: readiness and the launch lease are waited out on the real clock.
  it.live(
    "stops waiting for readiness at the preservation start and keeps the executor as a retained launch",
    () =>
      Effect.gen(function* () {
        // A 120 s MicroVM lifetime with a 300 s readiness timeout: the launch used to wait past its
        // own cap, the row `pending` and outside every drain.
        const jobs = captureJob("job_slow", "run_slow");
        const attempts = workspaceAttemptRepoStub();
        const runtimeInstances = workspaceRuntimeInstanceRepoStub();
        const leadMs = 60_000;
        const deadline = new Date(Date.now() + leadMs + 300).toISOString();
        const startedAt = Date.now();
        const exit = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_slow",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [neverReady(deadline)],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            preservationLeadMs: leadMs,
          }),
        ).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(Date.now() - startedAt).toBeLessThan(10_000);
        expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenLastCalledWith(
          expect.objectContaining({
            runId: "run_slow",
            status: "failed",
            errorCode: LAUNCH_RETAINED_ERROR_CODE,
            resourceId: "container-slow",
            runtimeDeadlineAt: new Date(deadline),
            errorMessage: expect.stringContaining("preservation starts"),
          }),
        );
        expect(attempts.markAttemptFailed).toHaveBeenCalledWith({ id: "run_slow" });
      }),
  );

  it.effect("hands the adapter the launch the create named, for the executor's boot env", () =>
    Effect.gen(function* () {
      const jobs = captureJob("job_named", "run_named");
      const attempts = {
        ...workspaceAttemptRepoStub(),
        getAttemptById: vi.fn((id: string) =>
          Effect.succeed(attemptRow({ id, ownerUserId: "user_1", launchId: "launch-named" })),
        ),
      };
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const launched: Array<{ launchId?: string | undefined }> = [];
      const runtimeAdapter = createRuntimeAdapterStub("docker", {
        launch: async (input) => {
          launched.push(input);
          return {
            adapter: "docker",
            resourceId: "container-named",
            reference: "sealant-named",
            status: "ready",
          };
        },
      });
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_named",
          credentialCipher: fakeCredentialCipher,
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
        }),
      ).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })), Effect.exit);
      expect(launched.map((input) => input.launchId)).toEqual(["launch-named"]);
    }),
  );

  // Live: readiness and the launch lease are waited out on the real clock.
  it.live(
    "stops waiting once its launch ownership was taken over (preempted by the deadline sweep)",
    () =>
      Effect.gen(function* () {
        const jobs = captureJob("job_preempted", "run_preempted");
        const attempts = workspaceAttemptRepoStub();
        let started = false;
        const waiting = neverReady(new Date(Date.now() + 3_600_000).toISOString());
        const adapter: RuntimeAdapter = {
          ...waiting,
          launch: (input, hooks) => {
            started = true;
            return waiting.launch(input, hooks);
          },
        };
        const runtimeInstances = {
          ...workspaceRuntimeInstanceRepoStub(),
          renewLaunchLease: vi.fn(() => Effect.sync(() => !started)),
        };
        const exit = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_preempted",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [adapter],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            launchLeaseMs: 1_000,
          }),
        ).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        expect(runtimeInstances.renewLaunchLease).toHaveBeenCalled();
        expect(runtimeInstances.upsertRuntimeInstance).toHaveBeenLastCalledWith(
          expect.objectContaining({
            status: "failed",
            errorCode: LAUNCH_RETAINED_ERROR_CODE,
            resourceId: "container-slow",
            errorMessage: expect.stringContaining("ownership was taken over"),
          }),
        );
      }),
    15_000,
  );

  // Review 6 #8: once the launch was taken over, it is its adopter's. The failure that follows
  // writes nothing over the adopted row (fenced on this worker's launch ownership), does not
  // mark the attempt failed over it, and leaves the launch material to whoever stops it.
  it.effect(
    "writes nothing over a launch its adopter took over, and keeps its launch material",
    () =>
      Effect.gen(function* () {
        const jobs = captureJob("job_adopted", "run_adopted");
        const attempts = workspaceAttemptRepoStub();
        const upserts: UpsertWorkspaceRuntimeInstanceInput[] = [];
        const runtimeInstances = {
          ...workspaceRuntimeInstanceRepoStub(),
          upsertRuntimeInstance: vi.fn((input: UpsertWorkspaceRuntimeInstanceInput) => {
            upserts.push(input);
            // Every write fenced on the launch ownership finds it taken (the row was adopted).
            return input.fenceLaunchOwner !== undefined && input.status === "failed"
              ? Effect.fail(
                  new WorkspaceRuntimeInstanceRepoInvariantError({
                    operation: "upsertRuntimeInstance",
                    message: LAUNCH_OWNERSHIP_LOST_MESSAGE,
                  }),
                )
              : Effect.succeed(runtimeInstanceRow({ runId: input.runId }));
          }),
          renewLaunchLease: vi.fn(() => Effect.succeed(false)),
        };
        const removed: string[] = [];
        const onLaunchRetained = vi.fn();
        const exit = yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_adopted",
            credentialCipher: fakeCredentialCipher,
            runtimeAdapters: [neverReady(new Date(Date.now() + 3_600_000).toISOString())],
            compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
            launchLeaseMs: 1_000,
            onLaunchRetained,
            launchMaterialStager: {
              stage: async () => ({}),
              removeSecretEnv: async () => {
                removed.push("secret-env");
              },
              removeAll: async () => {
                removed.push("all");
              },
            },
          }),
        ).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })), Effect.exit);
        expect(Exit.isFailure(exit)).toBe(true);
        const failed = upserts.filter((input) => input.status === "failed");
        expect(failed.length).toBeGreaterThan(0);
        // Only fenced: never an unconditional failed write over the adopter's row.
        expect(failed.every((input) => typeof input.fenceLaunchOwner === "string")).toBe(true);
        expect(attempts.markAttemptFailed).not.toHaveBeenCalled();
        expect(removed).toEqual([]);
        // The launch is its adopter's: nobody is told to stop it from here.
        expect(onLaunchRetained).not.toHaveBeenCalled();
      }),
    15_000,
  );
});

describe("a stop requested while the launch had recorded no executor", () => {
  /**
   * The launch's executor writes read back the row as the database holds it: with `stopped`, a
   * stop arrived before the launch recorded its executor and left the request on the row.
   */
  const launchWith = (stopRequested: boolean) => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_stop_launch",
          runId: "run_stop_launch",
          repository: "sealant/workspaces/demo",
          tag: "stop",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const runtimeInstances = {
      ...workspaceRuntimeInstanceRepoStub(),
      upsertRuntimeInstance: vi.fn((input: UpsertWorkspaceRuntimeInstanceInput) =>
        Effect.succeed(
          runtimeInstanceRow({
            runId: input.runId,
            status: input.status,
            adapter: input.adapter ?? null,
            resourceId: input.resourceId ?? null,
            stopReason: stopRequested && input.resourceId !== undefined ? "user" : null,
          }),
        ),
      ),
    };
    const identity = {
      adapter: "docker" as const,
      resourceId: "container-stop-launch",
      reference: "sealant-stop-launch",
    };
    let toldBeforeReady = false;
    const onLaunchStopRequested = vi.fn();
    const runtimeAdapter = createRuntimeAdapterStub("docker", {
      launch: vi.fn(async (_input, hooks) => {
        await callHook(hooks?.onStarted, identity);
        toldBeforeReady = onLaunchStopRequested.mock.calls.length > 0;
        await callHook(hooks?.onReady, identity);
        return { ...identity, status: "ready" as const };
      }),
    });
    return {
      onLaunchStopRequested,
      toldBeforeReady: () => toldBeforeReady,
      launch: processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_stop_launch",
          runtimeAdapters: [runtimeAdapter],
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          onLaunchStopRequested,
        }),
      ).pipe(
        Effect.provide(
          provideRepos({ jobs, runtimeInstances, attempts: workspaceAttemptRepoStub() }),
        ),
      ),
    };
  };

  it.effect("hands the executor to the stop once, as soon as it is recorded", () => {
    const { launch, onLaunchStopRequested, toldBeforeReady } = launchWith(true);
    return Effect.gen(function* () {
      yield* launch;
      expect(onLaunchStopRequested).toHaveBeenCalledTimes(1);
      expect(onLaunchStopRequested).toHaveBeenCalledWith(
        expect.objectContaining({
          runId: "run_stop_launch",
          adapter: "docker",
          stopReason: "user",
        }),
      );
      // At `onStarted`, before the launch waited on readiness.
      expect(toldBeforeReady()).toBe(true);
    });
  });

  it.effect("tells nobody when no stop was requested", () => {
    const { launch, onLaunchStopRequested } = launchWith(false);
    return Effect.gen(function* () {
      yield* launch;
      expect(onLaunchStopRequested).not.toHaveBeenCalled();
    });
  });
});

describe("the daemon build an executor boots, recorded at launch (review 3 #8)", () => {
  const launchWithDaemon = (sealantdImage: string) => {
    const jobs = workspaceBuildJobRepoStub({
      claimJobById: () =>
        buildJobRow({
          id: "job_daemon",
          runId: "run_daemon",
          repository: "sealant/workspaces/demo",
          tag: "capture",
          requestPayload: createWorkspaceBuildSpec({ osFamily: "nix" }),
        }),
    });
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const planWorkspaceSpec = vi.fn(() => ({
      osFamily: "nix" as const,
      platform: "linux/amd64" as const,
      imagePlan: plannedImage,
      containerfile: [
        "FROM nixos/nix:2.24.9",
        `COPY --chmod=755 --from=${sealantdImage} /usr/local/bin/sealantd /usr/local/bin/sealantd`,
      ].join("\n"),
      planHash: "plan-daemon",
    }));
    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_daemon",
          compileWorkspaceSpec: vi.fn(async () => createCompileResult({ id: "nix" })),
          planWorkspaceSpec,
        }),
      );
      return runtimeInstances.upsertRuntimeInstance.mock.calls[0]?.[0];
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  };

  it.effect("records a released daemon older than the recovery boot as without it", () =>
    Effect.gen(function* () {
      expect(yield* launchWithDaemon("ghcr.io/sealant-sh/sealantd:0.18.2")).toMatchObject({
        status: "pending",
        daemonImage: "ghcr.io/sealant-sh/sealantd:0.18.2",
        daemonRecoveryBoot: false,
      });
    }),
  );

  it.effect("records a released daemon with the recovery boot as with it", () =>
    Effect.gen(function* () {
      expect(yield* launchWithDaemon("ghcr.io/sealant-sh/sealantd:0.19.0")).toMatchObject({
        daemonImage: "ghcr.io/sealant-sh/sealantd:0.19.0",
        daemonRecoveryBoot: true,
      });
    }),
  );

  it.effect("records an undeclared development daemon as unknown", () =>
    Effect.gen(function* () {
      expect(yield* launchWithDaemon("sealantd-dev:local")).toMatchObject({
        daemonImage: "sealantd-dev:local",
        daemonRecoveryBoot: null,
      });
    }),
  );
});

describe("processWorkspaceBuildJobEffect: the image-build phase", () => {
  const planHash = "d".repeat(64);
  const planned = {
    osFamily: "fedora" as const,
    platform: "linux/amd64" as const,
    imagePlan: plannedImage,
    containerfile: "FROM fedora:41",
    planHash,
  };
  const keptImage = {
    repository: "sealant-workspace-fedora",
    tag: "plan-dddddddddddd",
    reference: "sealant-workspace-fedora:plan-dddddddddddd",
    digestReference: "sha256:kept",
    digest: "sha256:kept",
  };
  const job = () =>
    buildJobRow({
      id: "job_phase",
      runId: null,
      registryId: "local",
      repository: "session-cccc",
      tag: "sdk-33333333",
      requestPayload: createWorkspaceBuildSpec({ osFamily: "fedora" }),
      attemptCount: 1,
    });

  it.effect(
    "uses the plan's image the store kept when no publish is on record, building nothing",
    () => {
      const jobs = workspaceBuildJobRepoStub({ claimJobById: job });
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();
      const runtimeAdapter = createRuntimeAdapterStub("docker");
      const buildAndPublish = vi.fn(async () => {
        throw new Error("nothing may be built when the store kept the plan's image");
      });
      const findPublished = vi.fn(async () => ({
        publishedImage: keptImage,
        build: {
          ...createCompileResult({ id: "fedora" }),
          metadata: { defaultArtifactName: "sealant-workspace-fedora", notes: [], planHash },
        },
      }));
      const imageBuilder: WorkspaceImageBuilder = {
        isolation: "host",
        plan: () => planned,
        buildAndPublish,
        findPublished,
      };

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({ jobId: "job_phase", imageBuilder, runtimeAdapters: [runtimeAdapter] }),
        );
        expect(findPublished).toHaveBeenCalledWith({
          planned,
          repository: "sealant-workspace-fedora",
          tag: "plan-dddddddddddd",
        });
        expect(buildAndPublish).not.toHaveBeenCalled();
        expect(jobs.markJobSucceeded).toHaveBeenCalledWith(
          expect.objectContaining({
            id: "job_phase",
            publication: expect.objectContaining({
              kind: "oci",
              image: expect.objectContaining({ digest: "sha256:kept" }),
            }),
          }),
        );
        expect(runtimeAdapter.launch).toHaveBeenCalledWith(
          expect.objectContaining({
            publication: expect.objectContaining({
              kind: "oci",
              image: expect.objectContaining({ digest: "sha256:kept" }),
            }),
          }),
          expect.anything(),
        );
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    },
  );

  /** A build that never ends on its own: it reports a step, then waits until it is stopped. */
  const endlessBuild = () => {
    const stopped: { signal?: AbortSignal } = {};
    const imageBuilder: WorkspaceImageBuilder = {
      isolation: "host",
      plan: () => planned,
      buildAndPublish: (input) => {
        input.onProgress?.({
          step: 4,
          steps: 12,
          stepName: "RUN ./install.sh",
          progressAt: new Date().toISOString(),
        });
        if (input.signal !== undefined) stopped.signal = input.signal;
        return new Promise((_resolve, reject) => {
          input.signal?.addEventListener("abort", () => reject(new Error("stopped")));
        });
      },
    };
    return { imageBuilder, stopped };
  };

  it.live("stops a build that runs past the worker's bound, however much it prints", () => {
    const jobs = {
      ...workspaceBuildJobRepoStub({ claimJobById: job }),
      recordJobProgress: vi.fn((_input: unknown) => Effect.succeed(true)),
    };
    const { imageBuilder, stopped } = endlessBuild();
    return Effect.gen(function* () {
      const exit = yield* Effect.exit(
        processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_phase",
            imageBuilder,
            buildProgressIntervalMs: 100,
            imageBuildMaxMs: 400,
          }),
        ),
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(stopped.signal?.aborted).toBe(true);
      expect(jobs.markJobFailed).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "job_phase",
          errorCode: "image-build-timeout",
          errorMessage: expect.stringContaining("at step 4/12 (RUN ./install.sh)"),
        }),
      );
      expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances: workspaceRuntimeInstanceRepoStub(),
          attempts: workspaceAttemptRepoStub(),
        }),
      ),
    );
  });

  it.live("stops building once its claim is gone, and records nothing over it", () => {
    const jobs = {
      ...workspaceBuildJobRepoStub({ claimJobById: job }),
      // Another worker took the job over (or a stop cancelled it): the fenced write lands nowhere.
      recordJobProgress: vi.fn((_input: unknown) => Effect.succeed(false)),
    };
    const { imageBuilder, stopped } = endlessBuild();
    const runtimeAdapter = createRuntimeAdapterStub("docker");
    return Effect.gen(function* () {
      const result = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_phase",
          imageBuilder,
          buildProgressIntervalMs: 100,
          runtimeAdapters: [runtimeAdapter],
        }),
      );
      expect(result).toBeNull();
      expect(stopped.signal?.aborted).toBe(true);
      expect(jobs.markJobFailed).not.toHaveBeenCalled();
      expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances: workspaceRuntimeInstanceRepoStub(),
          attempts: workspaceAttemptRepoStub(),
        }),
      ),
    );
  });

  it.live("stops building once a failing renewal lets its lease run out", () => {
    const jobs = {
      ...workspaceBuildJobRepoStub({ claimJobById: job }),
      // The database refuses every renewal: the lease taken with the claim is the last one.
      recordJobProgress: vi.fn((_input: unknown) =>
        Effect.fail(
          new WorkspaceBuildJobRepoUnexpectedError({
            operation: "recordJobProgress",
            message: "connection lost",
            cause: new Error("connection lost"),
          }),
        ),
      ),
    };
    const { imageBuilder, stopped } = endlessBuild();
    const runtimeAdapter = createRuntimeAdapterStub("docker");
    return Effect.gen(function* () {
      const result = yield* processWorkspaceBuildJobEffect(
        baseOptions({
          jobId: "job_phase",
          imageBuilder,
          buildProgressIntervalMs: 100,
          leaseDurationMs: 600,
          runtimeAdapters: [runtimeAdapter],
        }),
      );
      expect(result).toBeNull();
      expect(stopped.signal?.aborted).toBe(true);
      // The first failures fell inside the lease and were let pass.
      expect(jobs.recordJobProgress.mock.calls.length).toBeGreaterThan(1);
      expect(jobs.markJobSucceeded).not.toHaveBeenCalled();
      expect(runtimeAdapter.launch).not.toHaveBeenCalled();
    }).pipe(
      Effect.provide(
        provideRepos({
          jobs,
          runtimeInstances: workspaceRuntimeInstanceRepoStub(),
          attempts: workspaceAttemptRepoStub(),
        }),
      ),
    );
  });

  it.live("records a build's progress on its job while it runs, under its claim", () => {
    const jobs = {
      ...workspaceBuildJobRepoStub({ claimJobById: job }),
      recordJobProgress: vi.fn((_input: unknown) => Effect.succeed(true)),
    };
    const attempts = workspaceAttemptRepoStub();
    const runtimeInstances = workspaceRuntimeInstanceRepoStub();
    const progress = {
      step: 2,
      steps: 12,
      stepName: "RUN apt-get update",
      progressAt: "2026-10-07T20:45:00.000Z",
      stallTimeoutMs: 600_000,
    };
    const imageBuilder: WorkspaceImageBuilder = {
      isolation: "host",
      plan: () => planned,
      // A slow build: it reports a step, then takes a while before it publishes.
      buildAndPublish: async (input) => {
        input.onProgress?.(progress);
        await new Promise((resolve) => setTimeout(resolve, 400));
        return {
          publishedImage: keptImage,
          build: {
            ...createCompileResult({ id: "fedora" }),
            metadata: { defaultArtifactName: "sealant-workspace-fedora", notes: [], planHash },
          },
        };
      },
    };

    return Effect.gen(function* () {
      yield* processWorkspaceBuildJobEffect(
        baseOptions({ jobId: "job_phase", imageBuilder, buildProgressIntervalMs: 100 }),
      );
      // Written once (it did not change again), fenced on the claim, renewing its lease.
      expect(jobs.recordJobProgress).toHaveBeenCalledTimes(1);
      expect(jobs.recordJobProgress).toHaveBeenCalledWith({
        id: "job_phase",
        claim: { workerId: "worker-test", attemptCount: 1 },
        progress,
        leaseDurationMs: 60000,
      });
    }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
  });

  it.live(
    "passes capture token secretEnv directly (not host secretEnvDir) for paired-node launches",
    () => {
      const hostStageSpy = vi.fn(async () => ({ secretEnvDir: "/tmp/should-not-be-used" }));
      let capturedSecretEnv: Readonly<Record<string, string>> | undefined;
      let capturedSecretEnvDir: string | undefined;

      const pairedAdapter: RuntimeAdapter = {
        id: "paired-node",
        keepsRemains: true,
        supports: () => ({ supported: true }),
        launch: (input) =>
          Effect.sync(() => {
            capturedSecretEnv = input.secretEnv;
            capturedSecretEnvDir = input.secretEnvDir;
            return {
              adapter: "paired-node" as const,
              resourceId: "paired:node_cap_1:ctr_cap_1",
              reference: keptImage.digestReference,
              endpoint: "node://node_cap_1/ctr_cap_1",
              status: "ready" as const,
            };
          }),
        stop: () =>
          Effect.succeed({
            adapter: "paired-node" as const,
            resourceId: "paired:node_cap_1:ctr_cap_1",
            outcome: "stopped" as const,
          }),
      };

      const baseSpec = createWorkspaceBuildSpec({ osFamily: "fedora" });
      const captureSpec: NewWorkspace = {
        ...baseSpec,
        sources: {
          ...baseSpec.sources,
          workspace: {
            kind: "capture",
            endpoint: "https://mend.example.com/session/s_paired",
            worktreeId: "wt_paired",
          },
        },
        runtime: { ...baseSpec.runtime, nodeId: "node_cap_1" },
        target: {
          ...baseSpec.target,
          runtime: { family: "paired-node", mode: "require" },
        },
      };
      const sealedCaptureSecret = `sealed:${JSON.stringify({
        SEALANT_CAPTURE_TOKEN: "cap_tok_paired_node_123",
      })}`;
      const pairedJob = () =>
        buildJobRow({
          ...job(),
          id: "job_paired_capture",
          runId: "run_paired_capture",
          requestPayload: captureSpec,
          secretEnvSealed: sealedCaptureSecret,
        });
      const jobs = workspaceBuildJobRepoStub({ claimJobById: pairedJob });
      const attempts = workspaceAttemptRepoStub();
      const runtimeInstances = workspaceRuntimeInstanceRepoStub();

      const imageBuilder: WorkspaceImageBuilder = {
        isolation: "host",
        plan: () => planned,
        buildAndPublish: async () => ({
          publishedImage: keptImage,
          build: {
            ...createCompileResult({ id: "fedora" }),
            metadata: { defaultArtifactName: "sealant-workspace-fedora", notes: [], planHash },
          },
        }),
      };

      return Effect.gen(function* () {
        yield* processWorkspaceBuildJobEffect(
          baseOptions({
            jobId: "job_paired_capture",
            imageBuilder,
            runtimeAdapters: [pairedAdapter],
            credentialCipher: fakeCredentialCipher,
            launchMaterialStager: {
              stage: hostStageSpy,
              removeSecretEnv: async () => undefined,
              removeAll: async () => undefined,
            },
          }),
        );
        expect(hostStageSpy).not.toHaveBeenCalled();
        expect(capturedSecretEnvDir).toBeUndefined();
        expect(capturedSecretEnv).toEqual({
          SEALANT_CAPTURE_TOKEN: "cap_tok_paired_node_123",
        });
      }).pipe(Effect.provide(provideRepos({ jobs, runtimeInstances, attempts })));
    },
  );
});
