/**
 * Runtime-neutral launch material (docs/kubernetes-support-design.md §D6).
 *
 * "Launch material" is everything a workspace needs at boot that is neither part of the image nor
 * safe to put in an environment variable: dotfiles archives (several MiB) and the transient secret
 * env file. The Docker adapter receives host directories it bind-mounts read-only; Kubernetes has no
 * host to stage on, so the mechanism must be pluggable while the *contract* stays fixed:
 *
 *   - `manifest.json` + `<index>.tar.gz` is what `sealantd boot` (`boot/dotfiles.rs::apply_archives`)
 *     reads from `SEALANT_DOTFILES_ARCHIVE_DIR`;
 *   - `env.json` is what it reads once from `SEALANT_SECRET_ENV_FILE`.
 *
 * `LaunchMaterialStager` owns staging, the post-ready secret cleanup and the final cleanup. The
 * host-directory implementation below is the existing Docker behaviour, moved verbatim from
 * `worker/process-workspace-build-job.ts`.
 */
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { NewWorkspace } from "@sealant/validators";

/** Archive metadata as the daemon's manifest expects it (`crates/sealantd/src/boot/dotfiles.rs`). */
export interface DotfilesArchiveManifestEntry {
  readonly file: string;
  readonly manager?: string;
  readonly target?: string;
  readonly bootstrap: boolean;
  readonly bootstrapCommand?: string;
}

/** Build the manifest the daemon consumes; shared by every stager so the contract has one source. */
export const buildDotfilesArchiveManifest = (
  archives: NewWorkspace["runtime"]["dotfilesArchives"],
): { readonly archives: readonly DotfilesArchiveManifestEntry[] } => ({
  archives: archives.map((archive, index) => ({
    file: `${index}.tar.gz`,
    ...(archive.manager === undefined ? {} : { manager: archive.manager }),
    ...(archive.target === undefined ? {} : { target: archive.target }),
    bootstrap: archive.bootstrap,
    ...(archive.bootstrapCommand === undefined
      ? {}
      : { bootstrapCommand: archive.bootstrapCommand }),
  })),
});

/** True when the spec has dotfiles archives the daemon should apply. */
export const hasDotfilesArchives = (spec: NewWorkspace): boolean =>
  spec.customization.applyDotfiles && spec.runtime.dotfilesArchives.length > 0;

export interface StageLaunchMaterialInput {
  readonly spec: NewWorkspace;
  /** Keys deterministic staging locations; null = no run id (legacy / unkeyed jobs). */
  readonly runId: string | null;
  /** Unsealed, policy-validated secret env. Undefined when the launch carries none. */
  readonly secretEnv?: Readonly<Record<string, string>>;
}

/**
 * What an adapter receives. For the host-directory stager these are host paths the Docker adapter
 * bind-mounts; a Kubernetes stager returns runtime-specific handles instead (see PR 3).
 */
export interface StagedLaunchMaterial {
  readonly dotfilesArchiveDir?: string;
  readonly secretEnvDir?: string;
  /** Pass-through for runtimes that project the secret env themselves (Kubernetes). */
  readonly secretEnv?: Readonly<Record<string, string>>;
}

export interface LaunchMaterialStager {
  readonly stage: (input: StageLaunchMaterialInput) => Promise<StagedLaunchMaterial>;
  /** The daemon has consumed the secret env at boot: remove it, keep the rest. Idempotent. */
  readonly removeSecretEnv: (runId: string | null) => Promise<void>;
  /** Remove everything staged for the run (stop, failure). Idempotent. */
  readonly removeAll: (runId: string | null) => Promise<void>;
  /**
   * Stage the secret env again where the run's executor was created to read it (the same
   * location `stage` used), so a retained executor restarted on its own disk boots with it.
   * Absent where a restarted executor cannot read staged material (Kubernetes).
   */
  readonly restageSecretEnv?: (
    runId: string,
    secretEnv: Readonly<Record<string, string>>,
  ) => Promise<void>;
}

/**
 * Where staged dotfiles archive dirs must live. `docker run -v` resolves paths on the DAEMON'S
 * host filesystem: a worker running inside the self-host compose stack must write through the
 * control-socket directory (`WORKSPACE_CONTROL_SOCKET_HOST_DIR`) — the one path the stack
 * bind-mounts at the SAME location on both sides — or the workspace receives an empty mount and
 * boot aborts. A host-run worker (dev, tests) stages in the system tmpdir as before.
 */
export const dotfilesStagingRoot = (controlSocketHostDir: string | undefined): string =>
  controlSocketHostDir === undefined || controlSocketHostDir === ""
    ? tmpdir()
    : join(controlSocketHostDir, "_dotfiles");

const dotfilesStagingDir = (root: string, runId: string | null): string =>
  join(root, `sealant-dotfiles-${runId ?? "unkeyed"}`);

/** Where the transient secret env file is staged; same daemon-host constraint as dotfiles. */
const secretEnvStagingDir = (root: string, runId: string | null): string =>
  join(root, `sealant-secret-env-${runId ?? "unkeyed"}`);

/**
 * Stage the spec's dotfiles archives into a host directory the adapter bind-mounts read-only:
 * `manifest.json` plus one `<index>.tar.gz` per archive. The path is deterministic per run so a
 * redelivered launch overwrites its own staging instead of leaking a new directory. A workspace
 * restart is a new run with its own staging: the API copies the archives from the previous build
 * job's payload into the new job (the attempt snapshot never holds them), and this stages them
 * again from that. Returns undefined when there is nothing to stage.
 */
const stageDotfilesArchives = async (
  root: string,
  spec: NewWorkspace,
  runId: string | null,
): Promise<string | undefined> => {
  if (!hasDotfilesArchives(spec)) {
    return undefined;
  }
  const archives = spec.runtime.dotfilesArchives;

  const directory = dotfilesStagingDir(root, runId);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true });

  const manifest = buildDotfilesArchiveManifest(archives);
  await writeFile(join(directory, "manifest.json"), `${JSON.stringify(manifest)}\n`, "utf8");
  for (const [index, archive] of archives.entries()) {
    await writeFile(join(directory, `${index}.tar.gz`), Buffer.from(archive.data, "base64"));
  }
  return directory;
};

/**
 * Stage the launch's secret environment as `<dir>/env.json` (dir 0700, file 0600) for the adapter
 * to bind-mount read-only; `sealantd boot` consumes it once. Deterministic per run so a redelivered
 * launch overwrites its own staging. The caller removes it the moment the workspace is ready.
 */
const stageSecretEnv = async (
  root: string,
  secretEnv: Readonly<Record<string, string>>,
  runId: string | null,
): Promise<string> => {
  const directory = secretEnvStagingDir(root, runId);
  await rm(directory, { recursive: true, force: true });
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, "env.json");
  await writeFile(file, JSON.stringify(secretEnv), { encoding: "utf8", mode: 0o600 });
  await chmod(file, 0o600);
  return directory;
};

/** Best-effort removal of the staged secret env dir under `root`; safe when nothing was staged. */
export const removeStagedSecretEnv = (root: string, runId: string | null): Promise<void> =>
  rm(secretEnvStagingDir(root, runId), { recursive: true, force: true });

/** Best-effort removal of the staged dotfiles dir under `root`; safe when nothing was staged. */
export const removeStagedDotfilesArchives = (root: string, runId: string | null): Promise<void> =>
  rm(dotfilesStagingDir(root, runId), { recursive: true, force: true });

/**
 * The Docker/self-host stager: host directories under `root` ({@link dotfilesStagingRoot}) the
 * adapter bind-mounts.
 */
export const createHostDirectoryLaunchMaterialStager = (root: string): LaunchMaterialStager => ({
  stage: async (input) => {
    const dotfilesArchiveDir = await stageDotfilesArchives(root, input.spec, input.runId);
    const secretEnvDir =
      input.secretEnv === undefined
        ? undefined
        : await stageSecretEnv(root, input.secretEnv, input.runId);
    return {
      ...(dotfilesArchiveDir === undefined ? {} : { dotfilesArchiveDir }),
      ...(secretEnvDir === undefined ? {} : { secretEnvDir }),
    };
  },
  removeSecretEnv: (runId) => removeStagedSecretEnv(root, runId),
  restageSecretEnv: async (runId, secretEnv) => {
    await stageSecretEnv(root, secretEnv, runId);
  },
  removeAll: async (runId) => {
    await removeStagedDotfilesArchives(root, runId);
    await removeStagedSecretEnv(root, runId);
  },
});

/** The stager under the system tmpdir, for a host-run worker and the paths given no stager. */
export const hostDirectoryLaunchMaterialStager: LaunchMaterialStager =
  createHostDirectoryLaunchMaterialStager(tmpdir());

/**
 * Pass-through stager for remote runtimes (`paired-node`) that carry `secretEnv` over their own
 * authenticated control channel rather than bind-mounting a directory from the worker host.
 */
export const passThroughLaunchMaterialStager: LaunchMaterialStager = {
  stage: async (input) => (input.secretEnv === undefined ? {} : { secretEnv: input.secretEnv }),
  removeSecretEnv: async () => undefined,
  removeAll: async () => undefined,
};
