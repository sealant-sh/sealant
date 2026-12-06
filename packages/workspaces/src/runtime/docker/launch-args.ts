/**
 * The pure parts of a launch: the container's name, its env and mount arguments, its clone auth, and
 * whether the adapter supports a blueprint at all.
 */

import { readFile } from "node:fs/promises";

import { needsEgressProxy } from "@sealant/api-contracts/network-policy";

import { getHarnessIntegration } from "../../harness/integrations.js";
import {
  CAPTURE_HARNESS_HOME_ENV,
  CAPTURE_SOURCE_ONLY_ENV,
  captureSourceEnv,
} from "../capture-source.js";
import {
  type RuntimeMountIntent,
  STANDBY_ROOT_MOUNT_PATH,
  bindRootMountPath,
  bindableMountsEnv,
  bindsEnv,
  dockerBindArgsForIntent,
} from "../mount-intent.js";
import {
  type RuntimeAdapterLaunchInput,
  type RuntimeAdapterSupport,
  type RuntimeAdapterSupportInput,
  type WorkspaceCloneAuth,
  parseRuntimeAdapterSupport,
  parseRuntimeAdapterSupportInput,
} from "../runtime-adapter.js";
import type { DockerAdapterContext } from "./context.js";
import { createAdapterError } from "./errors.js";

/** A run id as a container name token: lowercase, `[a-z0-9_.-]`, at most 48 characters. */
export const normalizeContainerToken = (value: string): string => {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9_.-]+/g, "-")
    .replace(/^-+/, "")
    .replace(/-+$/, "")
    .slice(0, 48);
};

export const buildContainerName = (input: RuntimeAdapterLaunchInput, prefix: string): string => {
  // Deterministic per-run name: a redelivered / reaper-republished / concurrent launch of the SAME
  // run resolves to the SAME container (find-or-create/adopt), never a duplicate (#4 double-launch).
  // We deliberately key on runId ONLY (no image/epoch suffix) so there is exactly one container per run.
  if (input.runId !== undefined) {
    const runToken = normalizeContainerToken(input.runId) || "run";
    return `${prefix}-${runToken}`;
  }
  // Fallback (no runId, e.g. ad-hoc/test launches): keep the legacy unique-per-launch name.
  const repositoryToken =
    normalizeContainerToken(input.publication.image.repository) || "workspace";
  const tagToken = normalizeContainerToken(input.publication.image.tag) || "latest";
  const suffix = Date.now().toString(36);
  return `${prefix}-${repositoryToken}-${tagToken}-${suffix}`;
};

/**
 * Caller/project (`runtime.userEnv`) `-e` args. Emitted FIRST in the `docker run` argv: docker
 * applies last-wins for duplicate `-e` flags, so everything platform-owned emitted later — the
 * sidecar `DOCKER_HOST`, clone auth, `SEALANT_*` controls, `platformEnv`, `credentialEnv` — beats
 * a user entry. Reserved-name validation already forbids those collisions at parse time; this
 * ordering is defense in depth, unlike legacy `runtime.env`, which keeps its historical
 * late-emission reach for stored-spec compatibility.
 */
export const userEnvArgs = (input: RuntimeAdapterLaunchInput): Array<string> => {
  return Object.entries(input.blueprint.runtime.userEnv).flatMap(([key, value]) => [
    "-e",
    `${key}=${value}`,
  ]);
};

/** The capture source's boot env as `-e` args (see `captureSourceEnv` for the contract). */
export const captureSourceEnvArgs = (
  source: Extract<
    RuntimeAdapterLaunchInput["blueprint"]["sources"]["workspace"],
    { kind: "capture" }
  >,
  stopGraceSeconds: number,
  launchId: string | undefined,
): Array<string> =>
  captureSourceEnv(source, {
    stopGraceMs: stopGraceSeconds * 1000,
    launchId,
  }).flatMap(([key, value]) => ["-e", `${key}=${value}`]);

export const envArgsFromBlueprint = (
  input: RuntimeAdapterLaunchInput,
  mountAllowedStoreRoots: string | undefined,
  /** The capture container's `--stop-timeout`: its shutdown final flush is bounded inside it. */
  captureStopGraceSeconds: number,
): Array<string> => {
  const source = input.blueprint.sources.workspace;
  const runtimeEnvArgs = Object.entries(input.blueprint.runtime.env).flatMap(([key, value]) =>
    (source.kind === "capture" &&
      source.harnessHome !== undefined &&
      key === CAPTURE_HARNESS_HOME_ENV) ||
    CAPTURE_SOURCE_ONLY_ENV.has(key)
      ? []
      : ["-e", `${key}=${value}`],
  );

  // The image carries every supported harness CLI; WHICH one this workspace
  // fronts is a launch fact, so its boot env is injected here rather than
  // baked as image ENV. Old per-harness images keep working: run env wins.
  const harnessIntegration = getHarnessIntegration(input.blueprint.harness.id);
  const harnessEnvArgs =
    harnessIntegration === undefined
      ? []
      : [
          "-e",
          `SEALANT_HARNESS_BANNER=Starting ${input.blueprint.harness.id} workspace`,
          "-e",
          `SEALANT_HARNESS_LAUNCH_COMMAND=${harnessIntegration.launchCommand}`,
        ];

  // Bindable mounts (sealantd ADR-0014): the roots the daemon may bind, and the binds to apply
  // before the harness starts. A standby source's own root rides SEALANT_WORKSPACE_MOUNT_HOST_PATH.
  const bindableEnv = bindableMountsEnv(input.blueprint);
  const bindsEnvValue = bindsEnv(input.binds);
  const bindEnvArgs = [
    ...(bindableEnv === undefined ? [] : ["-e", `SEALANT_BINDABLE_MOUNTS=${bindableEnv}`]),
    ...(bindsEnvValue === undefined ? [] : ["-e", `SEALANT_BINDS=${bindsEnvValue}`]),
  ];
  const sourceEnvArgs =
    source.kind === "standby"
      ? [
          "-e",
          "SEALANT_WORKSPACE_SOURCE=standby",
          "-e",
          `SEALANT_WORKSPACE_MOUNT_HOST_PATH=${source.rootPath}`,
          "-e",
          `SEALANT_MOUNT_ALLOWED_STORE_ROOTS=${mountAllowedStoreRoots ?? ""}`,
        ]
      : source.kind === "mount"
        ? // Mount-sourced workspace: the working directory is a caller-owned bind-mount. This is
          // sealantd's boot contract for mount mode — it skips clone/clone-auth, verifies the
          // mountpoint is established + writable, and re-validates the host path against the same
          // allowlist. Older daemons fail boot on the unknown source mode, the safe outcome.
          [
            "-e",
            "SEALANT_WORKSPACE_SOURCE=mount",
            "-e",
            `SEALANT_WORKSPACE_MOUNT_HOST_PATH=${source.hostPath}`,
            "-e",
            `SEALANT_MOUNT_ALLOWED_STORE_ROOTS=${mountAllowedStoreRoots ?? ""}`,
          ]
        : source.kind === "capture"
          ? // Capture-sourced workspace (sealantd ADR-0015): nothing mounted, nothing cloned by
            // the platform. The daemon materialises the worktree from the session channel onto the
            // container's own disk; its credential (`SEALANT_CAPTURE_TOKEN`) rides the secret env
            // file, never argv.
            captureSourceEnvArgs(source, captureStopGraceSeconds, input.launchId)
          : [
              "-e",
              `SEALANT_WORKSPACE_REPO_URL=${source.url}`,
              // No ref env at all when unset: sealantd then clones the remote's default branch.
              ...(source.ref === undefined
                ? []
                : ["-e", `SEALANT_WORKSPACE_REPO_REF=${source.ref}`]),
            ];
  return [
    ...sourceEnvArgs,
    ...bindEnvArgs,
    "-e",
    `SEALANT_OCI_RUNTIME=${input.blueprint.runtime.ociRuntime}`,
    ...harnessEnvArgs,
    ...runtimeEnvArgs,
  ];
};

/**
 * The `-v` bind for a mount-sourced workspace: the caller-owned host directory becomes the runtime
 * working directory. No `:ro` and no cleanup anywhere in stop/reap — the path is caller-owned and
 * must survive every lifecycle transition (stop, restart, expire, reap).
 */
export const workspaceMountArgs = (
  input: RuntimeAdapterLaunchInput,
  mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[] = dockerBindArgsForIntent,
): Array<string> => {
  const source = input.blueprint.sources.workspace;
  if (source.kind === "standby") {
    // The ROOT, hidden; the daemon binds the working directory to one of its subdirectories.
    return [
      ...mountArgsForIntent({
        sourcePath: source.rootPath,
        mountPath: STANDBY_ROOT_MOUNT_PATH,
        readOnly: false,
        purpose: "workspace-root",
      }),
    ];
  }
  if (source.kind !== "mount") {
    return [];
  }
  return [
    ...mountArgsForIntent({
      sourcePath: source.hostPath,
      mountPath: input.blueprint.runtime.workingDirectory,
      readOnly: false,
      purpose: "workspace",
    }),
  ];
};

/**
 * `-v` binds for the ADDITIONAL caller-owned mounts beside the primary source. `readOnly` (the
 * blueprint default) appends `:ro` — extra mounts widen what the workspace can see, not where its
 * work product lands. Same caller-owned guarantee as the primary mount: no cleanup anywhere in
 * stop/reap. The control plane has already enforced the allowlist and rejected container paths
 * overlapping the working directory.
 */
export const extraMountArgs = (
  input: RuntimeAdapterLaunchInput,
  mountArgsForIntent: (intent: RuntimeMountIntent) => readonly string[] = dockerBindArgsForIntent,
): Array<string> => {
  return input.blueprint.sources.mounts.flatMap((mount) => {
    let purpose: RuntimeMountIntent["purpose"] = "extra-mount";
    if (mount.bindable) {
      purpose = "extra-mount-root";
    } else if (mount.mountPath === mount.hostPath) {
      purpose = "git-common";
    }
    return [
      ...mountArgsForIntent({
        sourcePath: mount.hostPath,
        // A bindable mount's root goes to its hidden root path; the daemon owns the declared path.
        mountPath: mount.bindable ? bindRootMountPath(mount.mountPath) : mount.mountPath,
        readOnly: mount.readOnly,
        purpose,
      }),
    ];
  });
};

/**
 * Whether this adapter can run a blueprint: `egress` when the host runs per-workspace egress,
 * `proxy` when it runs egress proxies. A policy it cannot enforce is refused, never downgraded.
 */
export const supportForInput = (
  input: RuntimeAdapterSupportInput,
  egress: boolean,
  proxy: boolean,
): RuntimeAdapterSupport => {
  const targetRuntime = input.blueprint.target.runtime.family;

  if (targetRuntime !== "auto" && targetRuntime !== "docker") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime",
      message: "The Docker runtime adapter only supports target.runtime.family of auto or docker.",
    });
  }

  if (input.blueprint.runtime.persistence !== "ephemeral") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Docker runtime adapter currently supports only ephemeral workspaces.",
    });
  }

  if (!input.blueprint.runtime.network.outbound) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: "The Docker runtime adapter currently requires outbound network access.",
    });
  }

  // gVisor's netstack takes its routes when the sandbox starts and ignores the namespace's own,
  // so no guard reaches it: with per-workspace egress, whose private-range guard nothing opens,
  // it never launches.
  if (egress && input.blueprint.runtime.ociRuntime === "runsc") {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "The Docker runtime adapter cannot refuse private addresses inside a gVisor (runsc) workspace, and this host runs every workspace behind that guard. Use runc.",
    });
  }
  // Without it, such a workspace launches only with the metadata address open.
  if (
    input.blueprint.runtime.ociRuntime === "runsc" &&
    !input.blueprint.runtime.network.cloudMetadata
  ) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "The Docker runtime adapter cannot refuse the cloud metadata address inside a gVisor (runsc) workspace. Use runc, or set runtime.network.cloudMetadata to launch it with the address reachable.",
    });
  }

  // Fail closed (§8.3): a policy this runtime cannot enforce is refused, never downgraded.
  const policy = input.blueprint.networkPolicy;
  if (policy?.requireVmIsolation === true) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "This workspace's policy requires its own VM, and a Docker workspace is a container on a shared kernel. Switch the runtime to Host VM (host-vm).",
    });
  }
  if (policy?.mode === "restricted" && input.blueprint.tooling.services?.docker?.enabled === true) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "Restricted egress cannot be enforced on Docker inside a Docker workspace: its Docker service reaches the network on its own, past the egress proxy. Turn Docker off for this workspace, or switch the runtime to Host VM (host-vm).",
    });
  }
  if (needsEgressProxy(input.blueprint) && !proxy) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "runtime-requirement-unsupported",
      message:
        "This workspace needs its own egress proxy (restricted egress or a brokered secret), and this deployment's Docker workers run none. Ask the operator to configure per-workspace egress networks (SEALANT_DOCKER_WORKSPACE_EGRESS_SUBNETS) with the egress proxy.",
    });
  }

  if (
    input.blueprint.runtime.envFrom.length > 0 ||
    input.blueprint.runtime.kubernetes.serviceAccountName !== undefined
  ) {
    return parseRuntimeAdapterSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message:
        "Cluster env references (runtime.envFrom, kubernetes.serviceAccountName) resolve only on Kubernetes runtimes.",
    });
  }

  return parseRuntimeAdapterSupport({ supported: true });
};

export const dockerSupport = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterSupportInput,
): RuntimeAdapterSupport => {
  // SSH access needs no key material here: the gateway reaches the workspace over the daemon
  // control socket (gateway-spec §2), and client keys are authorized against the control plane.
  const parsed = parseRuntimeAdapterSupportInput(input);
  return supportForInput(parsed, ctx.egress !== undefined, ctx.proxies !== undefined);
};

export const resolveWorkspaceAuthKeyBase64 = async (
  ctx: DockerAdapterContext,
  cloneAuth: Extract<WorkspaceCloneAuth, { type: "file-ref" }>,
): Promise<string | undefined> => {
  const configuredPath = cloneAuth.path;

  if (configuredPath === undefined || configuredPath.length === 0) {
    return undefined;
  }

  let keyData: string;
  try {
    keyData = await readFile(configuredPath, "utf8");
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : `Could not read workspace clone key file: ${configuredPath}`;
    throw createAdapterError(
      "unsupported-access-mode",
      `Workspace clone key could not be read at '${configuredPath}': ${message}`,
    );
  }

  const trimmed = keyData.trim();
  if (trimmed.length === 0) {
    throw createAdapterError(
      "unsupported-access-mode",
      `Workspace clone key file is empty: ${configuredPath}`,
    );
  }

  return Buffer.from(`${trimmed}\n`, "utf8").toString("base64");
};

export const resolveWorkspaceCloneAuth = (
  ctx: DockerAdapterContext,
  input: RuntimeAdapterLaunchInput,
): WorkspaceCloneAuth | undefined => {
  if (input.workspaceCloneAuth !== undefined && input.workspaceCloneAuth.type !== "none") {
    return input.workspaceCloneAuth;
  }

  // Mount and standby sources have nothing to clone, so clone auth does not apply.
  const source = input.blueprint.sources.workspace;
  if (source.kind !== "git") {
    return undefined;
  }
  const configuredPath = source.authRef;
  if (configuredPath === undefined || configuredPath.length === 0) {
    return undefined;
  }

  return {
    type: "file-ref",
    path: configuredPath,
  };
};
