/**
 * BuildKit-Job builder against an in-memory API: pinned manifests, the exact buildctl argv, the
 * lifecycle (create → wait → digest → cleanup), adoption/retry of a previous Job, readable failures
 * carrying the log tail, a registry that never reports the manifest, and the image probe read back
 * from the pushed digest.
 */
import type { V1ConfigMap, V1Job, V1JobStatus, V1Pod, V1Secret } from "@kubernetes/client-node";
import { fakeService } from "@sealant/db/testing/fake-service";
import type { WorkspaceImageProbe } from "@sealant/validators";
import { Schema } from "effect";
import { describe, expect, it, vi } from "vitest";

import {
  ARCHLINUXARM_BUILDER_KEY,
  ARCHLINUXARM_KEY_FILE,
  type PlannedWorkspaceImageBuild,
} from "../../buildkit/index.js";
import type { RegistryClient } from "../../registry/index.js";
import { cases } from "../../runtime/docker-runtime-adapter.golden-fixture.js";
import type { CreateOutcome, DeleteOutcome } from "../../runtime/kubernetes/api.js";
import { LABEL_COMPONENT } from "../../runtime/kubernetes/config.js";
import type { KubernetesBuildApi } from "./api.js";
import {
  buildContextConfigMap,
  buildctlArgs,
  buildJob,
  buildJobName,
  COMPONENT_IMAGE_PROBE,
  dockerConfigJson,
  KubernetesImageBuildError,
  KubernetesWorkspaceImageBuilder,
  LABEL_PLAN_HASH,
  probeJob,
} from "./builder.js";
import { kubernetesBuildConfigSchema, type KubernetesBuildConfig } from "./config.js";

const config: KubernetesBuildConfig = Schema.decodeUnknownSync(kubernetesBuildConfigSchema)({
  namespace: "sealant-builds",
  pushRegistry: "zot.sealant.svc:5000",
  registryInsecure: true,
  registryCredentials: { username: "u", password: "p" },
  resources: { requests: { cpu: "1", memory: "2Gi" }, limits: { cpu: "4", memory: "8Gi" } },
  timeoutMs: 60_000,
});

interface Fake extends KubernetesBuildApi {
  readonly jobs: Map<string, V1Job>;
  readonly configMaps: Map<string, V1ConfigMap>;
  readonly secrets: Map<string, V1Secret>;
  readonly log: string[];
  nextStatus: "succeeded" | "failed" | "running";
  podLog: string;
  probeLog: string;
  probeStatus: V1JobStatus;
  readonly created: V1Job[];
  pods: V1Pod[];
  /** Called with the count of pod listings so far, before each answers. */
  onListPods: ((calls: number) => void) | undefined;
}

const fake = (): Fake => {
  const jobs = new Map<string, V1Job>();
  const configMaps = new Map<string, V1ConfigMap>();
  const secrets = new Map<string, V1Secret>();
  const log: string[] = [];
  let podListings = 0;
  const probeJobPolls = new Map<string, number>();
  const create = <T extends { metadata?: { name?: string | undefined } | undefined }>(
    store: Map<string, T>,
    kind: string,
    object: T,
  ): CreateOutcome<T> => {
    const name = object.metadata?.name ?? "";
    log.push(`create ${kind} ${name}`);
    if (store.has(name)) {
      return { outcome: "conflict" };
    }
    store.set(name, object);
    return { outcome: "created", object };
  };
  const del = (store: Map<string, unknown>, kind: string, name: string): DeleteOutcome => {
    log.push(`delete ${kind} ${name}`);
    return store.delete(name) ? "deleted" : "not-found";
  };
  const api: Fake = {
    namespace: "sealant-builds",
    jobs,
    configMaps,
    secrets,
    log,
    nextStatus: "succeeded",
    podLog: "",
    probeLog: "",
    probeStatus: { succeeded: 1 },
    created: [],
    pods: [{ metadata: { name: "build-pod-1" } }],
    onListPods: undefined,
    createJob: async (job) => {
      api.created.push(job);
      const outcome = create(jobs, "job", job);
      if (
        outcome.outcome === "created" &&
        job.metadata?.labels?.[LABEL_COMPONENT] === COMPONENT_IMAGE_PROBE
      ) {
        probeJobPolls.set(job.metadata.name ?? "", 0);
      }
      return outcome;
    },
    getJob: async (name) => {
      const job = jobs.get(name);
      if (job === undefined) {
        return undefined;
      }
      // A reader Job is still running at its first poll, as a real one is.
      const probePolls = probeJobPolls.get(name);
      if (probePolls !== undefined) probeJobPolls.set(name, probePolls + 1);
      const status =
        job.status ??
        (probePolls === 0
          ? { active: 1 }
          : probePolls !== undefined
            ? api.probeStatus
            : api.nextStatus === "succeeded"
              ? { succeeded: 1 }
              : api.nextStatus === "failed"
                ? { failed: 1 }
                : { active: 1 });
      return { ...job, status };
    },
    deleteJob: async (name) => del(jobs, "job", name),
    listJobs: async () => [...jobs.values()],
    createConfigMap: async (cm) => create(configMaps, "configmap", cm),
    deleteConfigMap: async (name) => del(configMaps, "configmap", name),
    createSecret: async (secret) => create(secrets, "secret", secret),
    deleteSecret: async (name) => del(secrets, "secret", name),
    listPods: async (): Promise<V1Pod[]> => {
      podListings += 1;
      api.onListPods?.(podListings);
      return api.pods;
    },
    readPodLogTail: async (_pod, container) => (container === "probe" ? api.probeLog : api.podLog),
  };
  return api;
};

const readers = (api: Fake): V1Job[] =>
  api.created.filter((job) => job.metadata?.labels?.[LABEL_COMPONENT] === COMPONENT_IMAGE_PROBE);

const registry = (digest: string | null) =>
  Object.assign(
    fakeService<RegistryClient>({
      ping: vi.fn(),
      repositoryExists: vi.fn(),
      listTags: vi.fn(),
      getManifest: vi.fn(),
      discoverExtensions: vi.fn(),
      publishOciImage: vi.fn(async () => {
        throw new Error("the Kubernetes builder must never call publishOciImage");
      }),
    }),
    { headManifest: vi.fn(async (_repository: string, _reference: string) => digest) },
  );

const builderFor = (
  api: Fake,
  registryClient: RegistryClient,
  overrides: Partial<KubernetesBuildConfig> = {},
) =>
  new KubernetesWorkspaceImageBuilder({
    platform: "linux/amd64",
    config: { ...config, ...overrides },
    api,
    registryClient,
    pollIntervalMs: 1,
    readSecretFile: async (path) => Buffer.from(`key-at-${path}`),
  });

const spec = cases.gitSource.blueprint;

describe("buildctlArgs / buildJob", () => {
  const planned = new KubernetesWorkspaceImageBuilder({
    platform: "linux/amd64",
    config,
    api: fake(),
    registryClient: registry("sha256:x"),
  }).plan(spec);

  it("pins the buildctl invocation", () => {
    expect(
      buildctlArgs({
        name: "build-abc",
        config,
        labels: {},
        planned,
        imageReference: "zot.sealant.svc:5000/sealant/ws:tag",
        secretIds: ["dotfiles_git_key"],
        hasDockerConfig: true,
      }),
    ).toEqual([
      "build",
      "--frontend",
      "dockerfile.v0",
      "--local",
      "context=/workspace",
      "--local",
      "dockerfile=/workspace",
      "--opt",
      "filename=Containerfile",
      "--opt",
      "platform=linux/amd64",
      "--secret",
      "id=dotfiles_git_key,src=/run/secrets/build/dotfiles_git_key",
      "--output",
      "type=image,name=zot.sealant.svc:5000/sealant/ws:tag,push=true,registry.insecure=true",
    ]);
  });

  it("builds a rootless, non-privileged Job with no SA token and bounded lifetime", () => {
    const job = buildJob({
      name: "build-abc",
      config,
      labels: { a: "b" },
      planned,
      imageReference: "r/x:y",
      secretIds: [],
      hasDockerConfig: true,
    });
    expect(job.spec?.backoffLimit).toBe(0);
    expect(job.spec?.ttlSecondsAfterFinished).toBe(3600);
    expect(job.spec?.activeDeadlineSeconds).toBe(60);
    const pod = job.spec?.template.spec;
    expect(pod?.restartPolicy).toBe("Never");
    expect(pod?.automountServiceAccountToken).toBe(false);
    expect(pod?.serviceAccountName).toBe("sealant-build");
    expect(pod?.securityContext).toEqual({
      runAsUser: 1000,
      runAsGroup: 1000,
      fsGroup: 1000,
      seccompProfile: { type: "Unconfined" },
      appArmorProfile: { type: "Unconfined" },
    });
    const container = pod?.containers[0];
    expect(container?.image).toBe("moby/buildkit:v0.20.2-rootless");
    expect(container?.command).toEqual(["buildctl-daemonless.sh"]);
    expect(container?.securityContext?.privileged).toBe(false);
    // newuidmap needs escalation (file caps); privileged stays off.
    expect(container?.securityContext?.allowPrivilegeEscalation).toBe(true);
    expect(container?.env).toEqual([
      { name: "BUILDKITD_FLAGS", value: "--oci-worker-no-process-sandbox" },
      { name: "DOCKER_CONFIG", value: "/run/secrets/docker" },
    ]);
    expect(pod?.volumes?.map((v) => v.name)).toEqual([
      "context",
      "buildkit",
      "buildkitd-config",
      "docker-config",
    ]);
    expect(pod?.containers[0]?.volumeMounts?.map((m) => m.mountPath)).toContain(
      "/home/user/.config/buildkit",
    );
    expect(JSON.stringify(job)).not.toContain("u:p");
  });

  it("builds for the plan's platform on a node of that architecture", () => {
    const manifests = (plannedFor: PlannedWorkspaceImageBuild) => ({
      name: "build-abc",
      config,
      labels: {},
      planned: plannedFor,
      imageReference: "r/x:y",
      secretIds: [],
      hasDockerConfig: false,
    });
    const onArm = (family: "fedora" | "arch") =>
      new KubernetesWorkspaceImageBuilder({
        platform: "linux/arm64",
        config,
        api: fake(),
        registryClient: registry("sha256:x"),
      }).plan({ ...spec, target: { ...spec.target, os: { family, mode: "require" } } });

    expect(buildJob(manifests(planned)).spec?.template.spec?.nodeSelector).toEqual({
      "kubernetes.io/arch": "amd64",
    });
    // In the workspaces' pool, as well.
    expect(
      buildJob({ ...manifests(planned), nodeSelector: { "sealant.sh/pool": "workspaces" } }).spec
        ?.template.spec?.nodeSelector,
    ).toEqual({ "sealant.sh/pool": "workspaces", "kubernetes.io/arch": "amd64" });
    const fedora = manifests(onArm("fedora"));
    expect(buildctlArgs(fedora)).toEqual(expect.arrayContaining(["--opt", "platform=linux/arm64"]));
    expect(buildJob(fedora).spec?.template.spec?.nodeSelector).toEqual({
      "kubernetes.io/arch": "arm64",
    });
    expect(buildContextConfigMap(fedora).data?.[ARCHLINUXARM_KEY_FILE]).toBeUndefined();

    // A custom base follows the platform its manifest offers; the Job still runs in the pool.
    const custom = manifests(
      new KubernetesWorkspaceImageBuilder({
        platform: "linux/arm64",
        config,
        api: fake(),
        registryClient: registry("sha256:x"),
      }).plan({
        ...spec,
        customization: { ...spec.customization, defaultShell: "bash", applyDotfiles: false },
        target: {
          ...spec.target,
          os: { family: "custom", mode: "require", baseImage: "acme/base:1" },
        },
      }),
    );
    expect(buildctlArgs(custom).join(" ")).not.toContain("platform=");
    expect(buildJob(custom).spec?.template.spec?.nodeSelector).toEqual({
      "kubernetes.io/arch": "arm64",
    });

    // Arch on arm64 starts from the Arch Linux ARM rootfs; its key rides in the context.
    const arch = manifests(onArm("arch"));
    expect(arch.planned.containerfile).toContain("AS archlinuxarm");
    expect(buildContextConfigMap(arch).data?.[ARCHLINUXARM_KEY_FILE]).toBe(
      ARCHLINUXARM_BUILDER_KEY,
    );
  });

  it("names Jobs deterministically from plan hash + repository + tag", () => {
    expect(buildJobName("h", "r", "t")).toBe(buildJobName("h", "r", "t"));
    expect(buildJobName("h", "r", "t")).not.toBe(buildJobName("h2", "r", "t"));
    expect(buildJobName("h", "r", "t")).toMatch(/^build-[0-9a-f]{12}$/);
  });

  it("renders a docker config with basic auth for the push registry", () => {
    expect(JSON.parse(dockerConfigJson("reg:5000", { username: "u", password: "p" }))).toEqual({
      auths: { "reg:5000": { auth: Buffer.from("u:p").toString("base64") } },
    });
  });
});

describe("KubernetesWorkspaceImageBuilder", () => {
  it("creates inputs + Job, waits, resolves the digest from the registry, cleans inputs", async () => {
    const api = fake();
    const reg = registry("sha256:deadbeef");
    const builder = builderFor(api, reg);

    const result = await builder.buildAndPublish({
      spec,
      repository: "sealant/ws",
      tag: "v1",
      buildId: "job_1",
    });

    expect(result.publishedImage).toEqual({
      repository: "sealant/ws",
      tag: "v1",
      reference: "zot.sealant.svc:5000/sealant/ws:v1",
      digestReference: "zot.sealant.svc:5000/sealant/ws@sha256:deadbeef",
      digest: "sha256:deadbeef",
    });
    expect(result.build.artifacts).toEqual([
      {
        kind: "oci-image",
        name: "sealant/ws:v1",
        reference: "zot.sealant.svc:5000/sealant/ws:v1",
        loader: "registry",
      },
    ]);
    expect(result.build.metadata?.planHash).toBe(builder.plan(spec).planHash);
    expect(reg.headManifest).toHaveBeenCalledWith("sealant/ws", "v1");
    expect(api.jobs.size).toBe(1);
    // Inputs are gone; the Job stays for its TTL.
    expect(api.configMaps.size).toBe(0);
    expect(api.secrets.size).toBe(0);
    const job = [...api.jobs.values()][0];
    expect(job?.metadata?.labels?.[LABEL_PLAN_HASH]).toBe(builder.plan(spec).planHash.slice(0, 63));
    expect(job?.metadata?.labels?.["sealant.sh/build-id"]).toBe("job_1");
    const cm = api.log.find((l) => l.startsWith("create configmap"));
    expect(cm).toBeDefined();
  });

  it("adopts a running Job for the same plan on redelivery", async () => {
    const api = fake();
    const builder = builderFor(api, registry("sha256:1"));
    const name = buildJobName(builder.plan(spec).planHash, "r", "t");
    await builder.buildAndPublish({ spec, repository: "r", tag: "t" });

    await builder.buildAndPublish({ spec, repository: "r", tag: "t" });

    expect(api.log.filter((l) => l === `create job ${name}`)).toHaveLength(2);
    expect(api.log).not.toContain(`delete job ${name}`);
    expect([...api.jobs.keys()]).toEqual([name]);
  });

  it("replaces a failed Job for the same plan and refuses one with foreign labels", async () => {
    const api = fake();
    const builder = builderFor(api, registry("sha256:1"));
    const name = buildJobName(builder.plan(spec).planHash, "r", "t");
    api.jobs.set(name, {
      metadata: { name, labels: { [LABEL_PLAN_HASH]: builder.plan(spec).planHash.slice(0, 63) } },
      status: { failed: 1 },
    });

    await builder.buildAndPublish({ spec, repository: "r", tag: "t" });
    expect(api.log).toContain(`delete job ${name}`);

    api.jobs.set(name, { metadata: { name, labels: { [LABEL_PLAN_HASH]: "other" } } });
    await expect(builder.buildAndPublish({ spec, repository: "r", tag: "t" })).rejects.toThrow(
      /refusing to adopt/,
    );
  });

  it("fails readably with the log tail when the Job fails, and cleans inputs", async () => {
    const api = fake();
    api.nextStatus = "failed";
    api.podLog = "error: failed to solve: rpc error\n";
    const builder = builderFor(api, registry("sha256:1"));
    await expect(builder.buildAndPublish({ spec, repository: "r", tag: "t" })).rejects.toThrow(
      /Build Job build-[0-9a-f]+ failed\.\n--- buildkit log tail ---\nerror: failed to solve/,
    );
    expect(api.configMaps.size).toBe(0);
  });

  it("fails when the registry never reports the pushed manifest", async () => {
    const api = fake();
    const builder = builderFor(api, registry(null));
    await expect(
      builder.buildAndPublish({ spec, repository: "r", tag: "t" }),
    ).rejects.toBeInstanceOf(KubernetesImageBuildError);
  });

  it("times out a Job that never completes", async () => {
    const api = fake();
    api.nextStatus = "running";
    let now = 0;
    const builder = new KubernetesWorkspaceImageBuilder({
      platform: "linux/amd64",
      config: { ...config, timeoutMs: 60_000 },
      api,
      registryClient: registry("sha256:1"),
      pollIntervalMs: 1,
      now: () => (now += 30_000),
    });
    await expect(builder.buildAndPublish({ spec, repository: "r", tag: "t" })).rejects.toThrow(
      /exceeded 60000 ms/,
    );
  });

  it("fails a Job no node can take once it has been unschedulable for the grace, and deletes it", async () => {
    const api = fake();
    api.nextStatus = "running";
    api.pods = [
      {
        metadata: { name: "build-pod-1" },
        status: {
          phase: "Pending",
          conditions: [
            {
              type: "PodScheduled",
              status: "False",
              reason: "Unschedulable",
              message:
                "0/3 nodes are available: 3 node(s) didn't match Pod's node affinity/selector.",
            },
          ],
        },
      },
    ];
    let now = 0;
    const builder = new KubernetesWorkspaceImageBuilder({
      platform: "linux/arm64",
      nodeSelector: { "sealant.sh/pool": "workspaces" },
      config: { ...config, timeoutMs: 3_600_000 },
      api,
      registryClient: registry("sha256:1"),
      pollIntervalMs: 1,
      unschedulableGraceMs: 300_000,
      now: () => (now += 60_000),
    });
    await expect(builder.buildAndPublish({ spec, repository: "r", tag: "t" })).rejects.toThrow(
      /could not be scheduled for 5 min: no node it can run on has sealant\.sh\/pool=workspaces, kubernetes\.io\/arch=arm64\. 0\/3 nodes/,
    );
    expect(api.jobs.size).toBe(0);
    expect(api.configMaps.size).toBe(0);
  });

  it("waits out a Pod that is unschedulable only for a while, as a scaling node pool makes it", async () => {
    const api = fake();
    api.nextStatus = "running";
    api.pods = [
      {
        metadata: { name: "build-pod-1" },
        status: {
          conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable" }],
        },
      },
    ];
    // Scheduled on the third look, before the grace ran out.
    api.onListPods = (calls) => {
      if (calls === 3) api.nextStatus = "succeeded";
    };
    let now = 0;
    const builder = new KubernetesWorkspaceImageBuilder({
      platform: "linux/amd64",
      config: { ...config, timeoutMs: 3_600_000 },
      api,
      registryClient: registry("sha256:1"),
      pollIntervalMs: 1,
      unschedulableGraceMs: 300_000,
      now: () => (now += 10_000),
    });
    await expect(
      builder.buildAndPublish({ spec, repository: "r", tag: "t" }),
    ).resolves.toBeDefined();
  });

  it("projects build secrets from worker files into a Secret and mounts them", async () => {
    const api = fake();
    const builder = builderFor(api, registry("sha256:1"));
    const withDotfiles = {
      ...spec,
      sources: {
        ...spec.sources,
        inputs: [
          {
            id: "dotfiles",
            kind: "git" as const,
            purpose: "dotfiles" as const,
            provider: "generic" as const,
            url: "https://github.com/me/dotfiles.git",
            authRef: "/keys/dotfiles_ed25519",
          },
        ],
      },
    };
    const planned = builder.plan(withDotfiles);
    expect(planned.imagePlan.buildSecrets.map((s) => s.id)).toEqual(["dotfiles_git_key"]);
    await builder.buildAndPublish({ spec: withDotfiles, repository: "r", tag: "t" });
    const created = api.log.find((l) => l.startsWith("create secret") && l.endsWith("-secrets"));
    expect(created).toBeDefined();
    const job = [...api.jobs.values()][0];
    expect(job?.spec?.template.spec?.containers[0]?.args).toContain(
      "id=dotfiles_git_key,src=/run/secrets/build/dotfiles_git_key",
    );
    expect(api.secrets.size).toBe(0);
  });

  describe("the image probe, read back from the pushed digest", () => {
    const probe: WorkspaceImageProbe = {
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
      sealantd: { schemaVersion: 1, supports: ["dotfiles.user", "exec.user", "restore.owner_map"] },
    };
    const digestReference = "zot.sealant.svc:5000/r@sha256:1";

    it("records what a reader Job on the digest prints, then deletes the Job", async () => {
      const api = fake();
      api.probeLog = `${JSON.stringify(probe)}\n`;
      const builder = builderFor(api, registry("sha256:1"), { imagePullSecret: "zot-pull" });

      const result = await builder.buildAndPublish({ spec, repository: "r", tag: "t" });

      expect(result.build.metadata?.imageProbe).toEqual(probe);
      const [reader] = readers(api);
      const name = reader?.metadata?.name ?? "";
      expect(name).toMatch(
        new RegExp(`^${buildJobName(builder.plan(spec).planHash, "r", "t")}-probe-[0-9a-f]{8}$`),
      );
      expect(reader).toEqual(
        probeJob({
          name,
          config: { ...config, imagePullSecret: "zot-pull" },
          image: result.publishedImage,
          platform: "linux/amd64",
        }),
      );
      expect(reader?.spec?.template.spec?.containers[0]?.image).toBe(digestReference);
      expect(api.log).toContain(`delete job ${name}`);
    });

    it("runs only cat on the digest, never the entrypoint, under a restricted posture", () => {
      const job = probeJob({
        name: "build-abc-probe-01234567",
        config: { ...config, imagePullSecret: "zot-pull", timeoutMs: 30 * 60_000 },
        image: {
          repository: "r",
          tag: "t",
          reference: "zot.sealant.svc:5000/r:t",
          digestReference,
          digest: "sha256:1",
        },
        platform: "linux/arm64",
        nodeSelector: { pool: "workspaces" },
      });
      expect(job.metadata).toEqual({
        name: "build-abc-probe-01234567",
        namespace: "sealant-builds",
        labels: {
          "app.kubernetes.io/managed-by": "sealant",
          "app.kubernetes.io/component": "image-probe",
        },
      });
      expect(job.spec?.backoffLimit).toBe(0);
      expect(job.spec?.activeDeadlineSeconds).toBe(600);
      const pod = job.spec?.template.spec;
      expect(pod?.restartPolicy).toBe("Never");
      expect(pod?.serviceAccountName).toBeUndefined();
      expect(pod?.automountServiceAccountToken).toBe(false);
      expect(pod?.enableServiceLinks).toBe(false);
      expect(pod?.imagePullSecrets).toEqual([{ name: "zot-pull" }]);
      expect(pod?.nodeSelector).toEqual({ pool: "workspaces", "kubernetes.io/arch": "arm64" });
      expect(pod?.securityContext).toEqual({
        runAsNonRoot: true,
        runAsUser: 65534,
        runAsGroup: 65534,
        seccompProfile: { type: "RuntimeDefault" },
      });
      expect(pod?.containers).toEqual([
        {
          name: "probe",
          image: digestReference,
          command: ["/bin/sh", "-c", "cat /etc/sealant/image-probe.json"],
          resources: {
            requests: { cpu: "10m", memory: "16Mi" },
            limits: { cpu: "100m", memory: "64Mi" },
          },
          securityContext: {
            allowPrivilegeEscalation: false,
            readOnlyRootFilesystem: true,
            capabilities: { drop: ["ALL"] },
          },
        },
      ]);
      expect(pod?.volumes).toBeUndefined();
    });

    it("gives the reader no longer than the build's own timeout", () => {
      const job = probeJob({
        name: "build-abc-probe-01234567",
        config: { ...config, timeoutMs: 120_000 },
        image: {
          repository: "r",
          tag: "t",
          reference: "zot.sealant.svc:5000/r:t",
          digestReference,
          digest: "sha256:1",
        },
        platform: "linux/amd64",
      });
      expect(job.spec?.activeDeadlineSeconds).toBe(120);
    });

    it("records the probe on two concurrent builds of one plan", async () => {
      const api = fake();
      api.probeLog = JSON.stringify(probe);
      const builder = builderFor(api, registry("sha256:1"));

      const results = await Promise.all([
        builder.buildAndPublish({ spec, repository: "r", tag: "t" }),
        builder.buildAndPublish({ spec, repository: "r", tag: "t" }),
      ]);

      expect(results.map((result) => result.build.metadata?.imageProbe)).toEqual([probe, probe]);
      expect(new Set(readers(api).map((job) => job.metadata?.name)).size).toBe(2);
    });

    it("leaves the build without a probe, and says why, when the answer is unreadable", async () => {
      const api = fake();
      api.probeLog = '{"version":1,"tools":{"sudo":tr';
      const result = await builderFor(api, registry("sha256:1")).buildAndPublish({
        spec,
        repository: "r",
        tag: "t",
      });
      expect(result.publishedImage.digestReference).toBe(digestReference);
      expect(result.build.metadata).not.toHaveProperty("imageProbe");
      expect(result.build.metadata?.notes).toContainEqual(
        expect.stringMatching(
          /^The image probe could not be read back from zot\.sealant\.svc:5000\/r@sha256:1: /,
        ),
      );
    });

    for (const [why, setup, reason] of [
      [
        "a container that cannot start",
        (api: Fake) => {
          api.pods = [
            {
              metadata: { name: "probe-pod" },
              status: {
                containerStatuses: [
                  {
                    name: "probe",
                    image: digestReference,
                    imageID: "",
                    ready: false,
                    restartCount: 0,
                    state: { waiting: { reason: "ErrImagePull", message: "pull access denied" } },
                  },
                ],
              },
            },
          ];
        },
        "ErrImagePull: pull access denied",
      ],
      [
        "the Job's deadline",
        (api: Fake) => {
          api.pods = [];
          api.probeStatus = {
            failed: 1,
            conditions: [
              {
                type: "Failed",
                status: "True",
                reason: "DeadlineExceeded",
                message: "Job was active longer than specified deadline",
              },
            ],
          };
        },
        "DeadlineExceeded: Job was active longer than specified deadline",
      ],
      [
        "what the reader printed",
        (api: Fake) => {
          api.probeLog = "cat: can't open '/etc/sealant/image-probe.json': No such file";
        },
        "cat: can't open '/etc/sealant/image-probe.json': No such file",
      ],
    ] as const) {
      it(`names ${why} when the reader Job fails, and deletes the Job`, async () => {
        const api = fake();
        api.probeStatus = { failed: 1 };
        setup(api);
        const builder = builderFor(api, registry("sha256:1"));

        const result = await builder.buildAndPublish({ spec, repository: "r", tag: "t" });

        const name = readers(api)[0]?.metadata?.name ?? "";
        expect(result.build.metadata).not.toHaveProperty("imageProbe");
        expect(result.build.metadata?.notes).toContain(
          `The image probe could not be read back from ${digestReference}: Job ${name} failed: ${reason}`,
        );
        expect(api.jobs.has(name)).toBe(false);
      });
    }

    it("leaves a reader Job it did not create alone", async () => {
      const api = fake();
      const taken: Fake = {
        ...api,
        createJob: async (job) =>
          job.metadata?.labels?.[LABEL_COMPONENT] === COMPONENT_IMAGE_PROBE
            ? { outcome: "conflict" }
            : api.createJob(job),
      };

      const result = await builderFor(taken, registry("sha256:1")).buildAndPublish({
        spec,
        repository: "r",
        tag: "t",
      });

      expect(result.build.metadata).not.toHaveProperty("imageProbe");
      expect(api.log.filter((line) => line.includes("-probe-"))).toEqual([]);
    });

    it("reads the probe of a published image back from its digest", async () => {
      const api = fake();
      api.probeLog = JSON.stringify(probe);
      const builder = builderFor(api, registry("sha256:1"));
      const planned = builder.plan(spec);

      const readback = await builder.readProbe({
        planned,
        image: {
          repository: "r",
          tag: "t",
          reference: "zot.sealant.svc:5000/r:t",
          digestReference,
          digest: "sha256:1",
        },
      });

      expect(readback).toEqual({ kind: "read", probe });
      const [reader] = readers(api);
      expect(reader?.metadata?.name).toMatch(
        new RegExp(`^${buildJobName(planned.planHash, "r", "t")}-probe-`),
      );
      expect(reader?.spec?.template.spec?.containers[0]?.image).toBe(digestReference);
    });
  });
});
