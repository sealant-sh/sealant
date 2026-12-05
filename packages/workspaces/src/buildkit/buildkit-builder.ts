import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import {
  boatSupport,
  parseWorkspaceBlueprint,
  parseBuildkitOsBuilderCompileInput,
  parseBuildkitOsBuilderCompileResult,
  parseOsBuilderSupport,
  parseWorkspaceImageProbe,
  type BuildkitBuildSpec,
  type BuildkitDistroOsFamily,
  type BuildkitOsBuilderCompileResult,
  type BuildkitPackageManager,
  type BuildkitTargetOsFamily,
  type OsBuilderSupport,
  type ResolvedImagePackage,
  type ResolvedImagePlan,
  type WorkspaceBlueprint,
  type WorkspaceImagePlatform,
  type WorkspaceImageProbe,
} from "@sealant/validators";

import { childProcessEnv } from "../child-process-env.js";
import {
  getHarnessIntegration,
  imageHarnessIntegrations,
  isBakedHarnessId,
  type HarnessIntegration,
} from "../harness/integrations.js";
import {
  ARCHLINUXARM_BUILDER_KEY,
  ARCHLINUXARM_KEY_FILE,
  ARCHLINUXARM_ROOTFS,
  renderArchlinuxArmBase,
} from "./archlinuxarm.js";
import {
  createImageBuildProgressTracker,
  describeImageBuildStep,
  type ImageBuildProgress,
} from "./build-progress.js";
import {
  familyInstall,
  releaseInstallPackages,
  UnknownWorkspacePackageError,
  UnsupportedWorkspacePackageError,
  renderReleaseInstall,
  releaseInstallCommands,
  unknownWorkspacePackageIds,
  unsupportedWorkspacePackages,
  WORKSPACE_PACKAGE_CATALOG,
} from "./package-catalog.js";
import { renderPacmanWithMirrorFallback } from "./pacman.js";
import {
  GIT_SAFE_DIRECTORY_ANY,
  IMAGE_PROBE_PATH,
  NIX_BOOT_PATH,
  NIX_BOOT_SCRIPT,
  NIX_PROFILE,
  isPersonLayoutFamily,
  renderImageProbeStep,
  renderPersonLayoutSteps,
  personLayoutCommands,
  imageProbeCommands,
} from "./person-layout.js";

/**
 * This module contains the full BuildKit-backed executor implementation used by worker-side build
 * orchestration.
 *
 * Design notes:
 * - We keep all BuildKit and distro-specific logic in this package to avoid leaking container build
 *   concerns into `@sealant/workspace-composition` contracts.
 * - We return parsed/validated contract objects at boundaries so downstream consumers receive a
 *   stable shape even if internals evolve.
 * - We generate script and Dockerfile content as strings rather than template files so compile
 *   behavior can remain deterministic and easy to test with snapshot-like string assertions.
 */

/** Captured output from a command invocation used during image build/save steps. */
export interface BuildkitCommandResult {
  readonly stdout: string;
  readonly stderr: string;
}

/** Optional execution settings passed to the command runner. */
export interface BuildkitCommandOptions {
  readonly cwd?: string;
  /** Called with what the command writes (stdout and stderr), as it writes it. */
  readonly onOutput?: (text: string) => void;
  /**
   * Stop the command and fail it (code `command-idle-timeout`) when it writes nothing for this
   * long. Absent: no bound.
   */
  readonly idleTimeoutMs?: number;
  /** Stop the command and fail it (code `command-aborted`) when this signal aborts. */
  readonly signal?: AbortSignal;
}

/** The code a command runner fails with when the command wrote nothing for `idleTimeoutMs`. */
export const COMMAND_IDLE_TIMEOUT_CODE = "command-idle-timeout";
/** The code a command runner fails with when its `signal` aborted it. */
export const COMMAND_ABORTED_CODE = "command-aborted";
/** The code an image build fails with when it wrote nothing for its stall bound. */
export const IMAGE_BUILD_STALLED_CODE = "image-build-stalled";

/**
 * Injectable command runner abstraction.
 *
 * We keep this injectable for two reasons:
 * - deterministic tests can avoid spawning Docker by stubbing this function
 * - production callers can still rely on the default runner with BuildKit enabled
 */
export type BuildkitCommandRunner = (
  command: string,
  args: string[],
  options?: BuildkitCommandOptions,
) => Promise<BuildkitCommandResult>;

export interface BuildkitCompilerOptions {
  readonly commandRunner?: BuildkitCommandRunner;
  readonly autoOsFamilyOrder?: readonly BuildkitDistroOsFamily[];
  /**
   * Whether to `docker save` the built image to a tarball artifact (`loader: "docker-load"`).
   * False leaves the image only in the Engine that built it (`loader: "docker-engine"`) — the
   * single-host store launches from that same Engine, so the tarball would be pure overhead.
   * Defaults to true.
   */
  readonly emitTarball?: boolean;
  /** Called with the build's progress (step N of M, last output) as the builder reports it. */
  readonly onProgress?: (progress: ImageBuildProgress) => void;
  /**
   * Fail the build (code `image-build-stalled`) when the builder writes nothing for this long. A
   * build that keeps writing is never bounded: a slow mirror makes a slow build, not a failed one.
   * Absent: no bound.
   */
  readonly stallTimeoutMs?: number;
  /**
   * A directory BuildKit keeps its layer cache in between builds (`--cache-from`/`--cache-to
   * type=local`, one subdirectory per image name), so a build whose earlier steps match an
   * earlier build's reuses them even after the builder's own cache was pruned. Needs a builder
   * that can export cache: Docker's containerd image store (the default since Docker 29) or a
   * `docker-container` buildx builder. Absent: only the builder's own cache.
   */
  readonly cacheDirectory?: string;
  /** Stops the build (and fails the compile) when it aborts: the build lost its claim, or ran out of time. */
  readonly signal?: AbortSignal;
}

/**
 * The image label carrying the full plan hash an image was built from. A kept image is reused for
 * a plan only when it carries that plan's hash here: its `plan-<12 hex>` tag alone could have been
 * put on any image.
 */
export const PLAN_HASH_LABEL = "sh.sealant.plan-hash";

/**
 * Per-distro behavior contract used by planning and rendering.
 *
 * `shellPaths` and `sshdPath` are explicit so entrypoint and SSH templates do not rely on
 * assumptions that only hold for one distro family.
 */
interface DistroDefinition {
  readonly baseImage: string;
  readonly packageManager: BuildkitPackageManager;
  readonly internalPackages: readonly string[];
  /**
   * Distro-native package ids required by the `sealantd boot` supervisor that PID-1s every image.
   *
   * The control socket is bridged to the host over a `docker exec` relay that needs `socat`; no
   * base image ships it, so we install it per-distro. Always installed now that `sealantd boot` is
   * the mandatory entrypoint (clean cut — there is no longer a sealantd-disabled build path).
   */
  readonly sealantdPackages: readonly string[];
  readonly shellPaths: Record<"bash" | "zsh" | "fish", string>;
  readonly sshdPath: string;
  /** An entrypoint script of the family's own, in place of `sealantd boot`, which it must exec. */
  readonly boot?: { readonly path: string; readonly script: readonly string[] };
}

/**
 * Default process runner for Docker commands.
 *
 * Behavior invariants:
 * - forces `DOCKER_BUILDKIT=1` to activate BuildKit features (including secret mounts)
 * - buffers stdout/stderr for diagnostics and testing
 * - throws with a stable `code` (`buildkit-command-failed`) on non-zero exit or signal so callers
 *   can classify failures consistently
 */
export const runBuildkitCommand: BuildkitCommandRunner = (command, args, options) => {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: options?.cwd,
      env: childProcessEnv({ set: { DOCKER_BUILDKIT: "1" } }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    const commandError = (code: string, message: string) =>
      Object.assign(new Error(`${message}: ${command} ${args.join(" ")}`), { code });

    // Stopping the command (it went silent, or the caller aborted it): SIGTERM, then SIGKILL if
    // it ignores that. It is settled on the command's own exit, not on its pipes closing — a
    // grandchild it left behind can hold them open long after it is gone — and at once when it
    // has already exited.
    let stopped: Error | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const settleStopped = () => {
      if (killTimer !== undefined) clearTimeout(killTimer);
      child.stdout.destroy();
      child.stderr.destroy();
      if (stopped !== undefined) reject(stopped);
    };
    const stop = (error: Error) => {
      if (stopped !== undefined) return;
      stopped = error;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (child.exitCode !== null || child.signalCode !== null) {
        settleStopped();
        return;
      }
      child.once("exit", settleStopped);
      child.kill("SIGTERM");
      killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
      killTimer.unref();
    };

    // The idle bound: re-armed by every write.
    const idleTimeoutMs = options?.idleTimeoutMs;
    const armIdleTimer = () => {
      if (idleTimeoutMs === undefined || stopped !== undefined) return;
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      idleTimer = setTimeout(
        () =>
          stop(
            commandError(
              COMMAND_IDLE_TIMEOUT_CODE,
              `${command} wrote nothing for ${String(Math.round(idleTimeoutMs / 1000))} s and was stopped`,
            ),
          ),
        idleTimeoutMs,
      );
      idleTimer.unref();
    };
    armIdleTimer();

    const abortSignal = options?.signal;
    const onAbort = () => stop(commandError(COMMAND_ABORTED_CODE, `${command} was stopped`));
    if (abortSignal !== undefined) {
      if (abortSignal.aborted) onAbort();
      else abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    const onChunk = (chunks: Buffer[]) => (chunk: string | Buffer) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      chunks.push(buffer);
      armIdleTimer();
      options?.onOutput?.(buffer.toString("utf8"));
    };
    child.stdout.on("data", onChunk(stdoutChunks));
    child.stderr.on("data", onChunk(stderrChunks));

    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (idleTimer !== undefined) clearTimeout(idleTimer);
      if (killTimer !== undefined) clearTimeout(killTimer);
      abortSignal?.removeEventListener("abort", onAbort);
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8");

      if (stopped !== undefined) {
        reject(stopped);
        return;
      }

      if (signal !== null) {
        reject(
          Object.assign(
            new Error(`BuildKit command exited via signal ${signal}: ${command} ${args.join(" ")}`),
            { code: "buildkit-command-failed" },
          ),
        );
        return;
      }

      if (code !== 0) {
        reject(
          Object.assign(
            new Error(
              `BuildKit command failed with exit ${code ?? "unknown"}: ${command} ${args.join(" ")}\n${stderr || stdout}`,
            ),
            { code: "buildkit-command-failed" },
          ),
        );
        return;
      }

      resolve({ stdout, stderr });
    });
  });
};

/**
 * Central distro catalog.
 *
 * This table controls almost all platform-specific differences in compile output:
 * - base image selection
 * - package manager command style
 * - symbolic package id mapping
 * - shell and sshd binary paths used by rendered scripts
 *
 * When adding a new distro, this object is the first place to update.
 */
const distroDefinitions: Record<BuildkitDistroOsFamily, DistroDefinition> = {
  fedora: {
    baseImage: "fedora:41",
    packageManager: "dnf",
    internalPackages: [
      "bash",
      "ca-certificates",
      "coreutils",
      "git",
      // KEEP openssh-clients: git-over-ssh clone needs the ssh client (GIT_SSH_COMMAND in boot/git.rs).
      "openssh-clients",
      // The standalone sftp-server the gateway's SFTP bridge runs (gateway-spec §1.C, as the
      // workspace's SSH user): Fedora ships it only in openssh-server. Its sshd is never started
      // (the gateway reaches the daemon's control socket, not an inner sshd).
      "openssh-server",
      "shadow-utils",
    ],
    sealantdPackages: ["socat"],
    shellPaths: {
      bash: "/bin/bash",
      zsh: "/usr/bin/zsh",
      fish: "/usr/bin/fish",
    },
    sshdPath: "/usr/sbin/sshd",
  },
  arch: {
    baseImage: "archlinux:latest",
    packageManager: "pacman",
    internalPackages: ["bash", "ca-certificates", "coreutils", "git", "openssh", "shadow"],
    sealantdPackages: ["socat"],
    shellPaths: {
      bash: "/bin/bash",
      zsh: "/usr/bin/zsh",
      fish: "/usr/bin/fish",
    },
    sshdPath: "/usr/sbin/sshd",
  },
  ubuntu: {
    baseImage: "ubuntu:24.04",
    packageManager: "apt",
    internalPackages: [
      "bash",
      "ca-certificates",
      "coreutils",
      "git",
      // openssh-client (Debian naming): git-over-ssh clone needs the ssh client, same as the
      // fedora note above. No inner sshd — the gateway reaches the daemon control socket.
      "openssh-client",
      // The standalone sftp-server the gateway's SFTP bridge runs (gateway-spec §1.C).
      "openssh-sftp-server",
      // usermod lives in `passwd` on Debian/Ubuntu (preinstalled in the base image, pinned
      // explicitly so the `usermod -s` shell step never depends on base-image contents).
      "passwd",
    ],
    sealantdPackages: ["socat"],
    shellPaths: {
      bash: "/bin/bash",
      zsh: "/usr/bin/zsh",
      fish: "/usr/bin/fish",
    },
    sshdPath: "/usr/sbin/sshd",
  },
  nix: {
    baseImage: "nixos/nix:latest",
    packageManager: "nix",
    // gawk: nixos/nix has no awk, and pi's install checks its download with it.
    internalPackages: ["bash", "cacert", "coreutils", "gawk", "gitMinimal", "openssh", "shadow"],
    sealantdPackages: ["socat"],
    shellPaths: {
      bash: `${NIX_PROFILE}/bin/bash`,
      zsh: `${NIX_PROFILE}/bin/zsh`,
      fish: `${NIX_PROFILE}/bin/fish`,
    },
    sshdPath: `${NIX_PROFILE}/bin/sshd`,
    boot: { path: NIX_BOOT_PATH, script: NIX_BOOT_SCRIPT },
  },
};

/**
 * Arch on arm64 starts from the Arch Linux ARM rootfs (archlinuxarm.ts): Docker Hub's `archlinux`
 * image is x86_64 only. Every other family's base image is multi-arch, so it is native as it is.
 */
export const usesArchlinuxArm = (
  osFamily: BuildkitTargetOsFamily,
  platform: WorkspaceImagePlatform,
): boolean => osFamily === "arch" && platform === "linux/arm64";

/**
 * The platform a build asks BuildKit for: the plan's, but none for a custom base. Asked for none,
 * BuildKit builds for the platform the base's manifest offers and labels the image with it, so an
 * amd64-only base stays amd64 (and runs emulated on arm64) instead of being labelled arm64 while
 * it holds amd64 binaries.
 */
export const buildPlatformOf = (planned: {
  readonly osFamily: BuildkitTargetOsFamily;
  readonly platform: WorkspaceImagePlatform;
}): WorkspaceImagePlatform | undefined =>
  planned.osFamily === "custom" ? undefined : planned.platform;

/** The image's first stages: its base image, or the Arch Linux ARM rootfs. */
const renderBase = (plan: ResolvedImagePlan, platform: WorkspaceImagePlatform): string =>
  usesArchlinuxArm(plan.osFamily, platform)
    ? renderArchlinuxArmBase(distroDefinitions.fedora.baseImage)
    : `FROM ${plan.baseImage}`;

/**
 * Public GHCR image whose `/usr/local/bin/sealantd` binary is `COPY --from`'d into every workspace.
 *
 * Pinned to a digest-or-tag here (single source of truth) so the multi-stage copy stays
 * deterministic and easy to bump. The binary is multi-arch (amd64+arm64) so we inherit both without
 * bundling a local build context. A process overrides the pin with `SEALANT_SEALANTD_IMAGE`
 * ({@link bakedImagesFromEnv}) for daemon development: bake an unreleased local sealantd build
 * (e.g. `sealantd-dev:mount`) into workspace images without touching the released pin.
 */
export const sealantdImageReference =
  "ghcr.io/sealant-sh/sealantd-next:0.21.0-next.240@sha256:2029a028dd8a03f83dcc48586a603f256f4a1ad08afea5e4d55f9660c1cc7a04";

/** The images a workspace image copies sealant's own binaries from. */
export interface BakedImages {
  /** sealantd and its static socat relay. */
  readonly sealantd: string;
  /** The Docker CLI and its compose plugin, for a workspace with the Docker service. */
  readonly dockerCli: string;
}

/** The pinned images. */
export const defaultBakedImages: BakedImages = {
  sealantd: sealantdImageReference,
  dockerCli: "docker:27.5.1-cli",
};

/**
 * The images a process's settings name (`SEALANT_SEALANTD_IMAGE`, `SEALANT_DOCKER_CLI_IMAGE`),
 * the pins where unset. The API and the worker must name the same ones: they are part of the plan.
 */
export const bakedImagesFromEnv = (env: {
  readonly SEALANT_SEALANTD_IMAGE?: string | undefined;
  readonly SEALANT_DOCKER_CLI_IMAGE?: string | undefined;
}): BakedImages => ({
  sealantd: env.SEALANT_SEALANTD_IMAGE ?? defaultBakedImages.sealantd,
  dockerCli: env.SEALANT_DOCKER_CLI_IMAGE ?? defaultBakedImages.dockerCli,
});

/**
 * In-container control socket `sealantd boot` listens on. Build-static; promoted to
 * `ENV SEALANT_CONTROL_SOCKET` so `boot` reads it from the env contract. Matches the path the
 * sealantd transport/target code (`sealantd/target.ts`, `sealantd/boot.ts`) bridges into.
 */
const sealantdControlSocketPath = "/run/sealant/control.sock";

/**
 * Computes artifact/image naming used across metadata and OCI artifacts.
 *
 * Keeping this naming centralized prevents subtle drift between the image reference, default
 * artifact name, and metadata artifact names.
 */
/** Reduce an arbitrary OCI image reference to a stable, docker-safe name token. */
const baseImageNameToken = (baseImage: string): string => {
  const token = baseImage
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return token.length === 0 ? "image" : token;
};

const defaultImageNameForBlueprint = (
  blueprint: WorkspaceBlueprint,
  osFamily: BuildkitTargetOsFamily,
): string => {
  // Custom bases: one local image name per base reference (different bases must not fight over
  // one local tag between build and publish).
  const familyToken =
    osFamily === "custom"
      ? `custom-${baseImageNameToken(blueprint.target.os.baseImage ?? "image")}`
      : osFamily;
  // One shared image per OS family — every baked harness is in it. A blueprint whose harness is
  // an extra beyond the baked set (e.g. opencode) gets its own name; its content differs.
  return isBakedHarnessId(blueprint.harness.id)
    ? `sealant-workspace-${familyToken}`
    : `sealant-workspace-${familyToken}-${blueprint.harness.id}`;
};

/**
 * Shell-quotes arbitrary values for safe interpolation into generated shell scripts.
 *
 * We prefer this dedicated helper over ad-hoc quoting to reduce the chance of malformed commands
 * when user-provided values include spaces or quotes.
 */
const shellQuote = (value: string): string => {
  return `'${value.split("'").join(`'"'"'`)}'`;
};

/**
 * Special authRef namespace indicating that dotfiles auth should be deferred to runtime and resolved
 * through a GitHub installation repository token path.
 */
const gitHubInstallationRepositoryAuthRefPrefix = "github-installation-repository:";

/**
 * Parses the installation repository id out of a special authRef.
 *
 * Returns `undefined` for any non-matching or empty payload value to keep downstream branching
 * simple (`undefined` means "treat as regular/non-installation auth").
 */
const parseGitHubInstallationRepositoryAuthRef = (
  authRef: string | undefined,
): string | undefined => {
  if (
    authRef === undefined ||
    !authRef.startsWith(gitHubInstallationRepositoryAuthRefPrefix) ||
    authRef.length <= gitHubInstallationRepositoryAuthRefPrefix.length
  ) {
    return undefined;
  }

  return authRef.slice(gitHubInstallationRepositoryAuthRefPrefix.length);
};

/**
 * Removes duplicates while preserving first-seen order.
 *
 * We preserve order intentionally so package install commands remain deterministic and easy to debug
 * (and test) while still eliminating redundant package names.
 */
const normalizeInstallPackages = (packages: Iterable<string>): string[] => {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const pkg of packages) {
    if (seen.has(pkg)) {
      continue;
    }

    seen.add(pkg);
    normalized.push(pkg);
  }

  return normalized;
};

const getDotfilesSource = (blueprint: WorkspaceBlueprint) => {
  return blueprint.sources.inputs.find((input) => input.purpose === "dotfiles");
};

const createBuildkitCompilerError = (code: string, message: string) => {
  return Object.assign(new Error(message), { code });
};

const getBuildkitSupportForOs = (
  blueprint: WorkspaceBlueprint,
  osFamily: BuildkitTargetOsFamily,
): OsBuilderSupport => {
  const requestedOsFamily = blueprint.target.os.family;
  if (requestedOsFamily !== "auto" && requestedOsFamily !== osFamily) {
    return parseOsBuilderSupport({
      supported: false,
      reason: "unsupported-os",
      message: `The ${osFamily} BuildKit compiler only supports target.os.family of auto or ${osFamily}.`,
    });
  }

  const harnessIntegration = getHarnessIntegration(blueprint.harness.id);
  if (harnessIntegration === undefined) {
    return parseOsBuilderSupport({
      supported: false,
      reason: "unsupported-harness",
      message: `No AI harness integration is registered for '${blueprint.harness.id}'.`,
    });
  }

  for (const pkg of blueprint.tooling.packages) {
    if (pkg.id === "docker") {
      return parseOsBuilderSupport({
        supported: false,
        reason: "unsupported-package",
        message:
          "Docker must be requested through tooling.services.docker.enabled, not tooling.packages.",
      });
    }

    if (pkg.version !== undefined) {
      return parseOsBuilderSupport({
        supported: false,
        reason: "unsupported-package",
        message: `The ${osFamily} BuildKit compiler does not support package version pinning yet: ${pkg.id}.`,
      });
    }
  }

  const unsupportedInput = blueprint.sources.inputs.find((input) => input.purpose !== "dotfiles");
  if (unsupportedInput !== undefined) {
    return parseOsBuilderSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: `The ${osFamily} BuildKit compiler currently supports only dotfiles input sources, received '${unsupportedInput.purpose}'.`,
    });
  }

  const dotfilesInputs = blueprint.sources.inputs.filter((input) => input.purpose === "dotfiles");
  if (dotfilesInputs.length > 1) {
    return parseOsBuilderSupport({
      supported: false,
      reason: "unsupported-runtime-requirement",
      message: `The ${osFamily} BuildKit compiler currently supports only one dotfiles input source.`,
    });
  }

  if (osFamily === "custom") {
    // Custom bases guarantee a POSIX shell and nothing more, so shell selection cannot be
    // honored, and dotfiles managers (git + chezmoi/stow at build time) are not provisioned.
    if (blueprint.customization.defaultShell !== "bash") {
      return parseOsBuilderSupport({
        supported: false,
        reason: "unsupported-runtime-requirement",
        message:
          "Custom base images run /bin/sh; customization.defaultShell selection is not supported with target.os.family custom.",
      });
    }

    if (
      blueprint.customization.applyDotfiles &&
      (dotfilesInputs.length > 0 || blueprint.runtime.dotfilesArchives.length > 0)
    ) {
      return parseOsBuilderSupport({
        supported: false,
        reason: "unsupported-runtime-requirement",
        message: "Dotfiles are not supported with target.os.family custom yet.",
      });
    }
  }

  return parseOsBuilderSupport({ supported: true });
};

const defaultAutoOsFamilyOrder: readonly BuildkitDistroOsFamily[] = ["fedora", "arch", "nix"];

const resolveCandidateOsFamilies = (
  blueprint: WorkspaceBlueprint,
  autoOsFamilyOrder: readonly BuildkitDistroOsFamily[],
): readonly BuildkitTargetOsFamily[] => {
  if (blueprint.target.os.family === "auto") {
    return autoOsFamilyOrder;
  }

  return [blueprint.target.os.family];
};

export const selectBuildkitOsFamily = (input: {
  readonly blueprint: WorkspaceBlueprint;
  readonly autoOsFamilyOrder?: readonly BuildkitDistroOsFamily[];
}): BuildkitTargetOsFamily => {
  const autoOsFamilyOrder = input.autoOsFamilyOrder ?? defaultAutoOsFamilyOrder;
  const candidates = resolveCandidateOsFamilies(input.blueprint, autoOsFamilyOrder);

  let firstFailure: Exclude<OsBuilderSupport, { supported: true }> | undefined;

  for (const candidate of candidates) {
    const support = getBuildkitSupportForOs(input.blueprint, candidate);
    if (support.supported) {
      return candidate;
    }

    if (firstFailure === undefined) {
      firstFailure = support;
    }
  }

  if (firstFailure !== undefined) {
    throw createBuildkitCompilerError(firstFailure.reason, firstFailure.message);
  }

  throw createBuildkitCompilerError("unsupported-os", "No BuildKit target OS is available.");
};

const resolveHarnessIntegration = (blueprint: WorkspaceBlueprint): HarnessIntegration => {
  const integration = getHarnessIntegration(blueprint.harness.id);

  if (integration === undefined) {
    throw new Error(`No AI harness integration is registered for '${blueprint.harness.id}'.`);
  }

  return integration;
};

/**
 * Resolves all package requests into concrete install package names.
 *
 * Resolution order is important:
 * 1) user-requested tooling packages
 * 2) harness-required packages
 * 3) shell package for non-bash default shells
 * 4) dotfiles helper packages (`git` + manager-specific helpers)
 *
 * The returned list is not de-duplicated yet; de-duplication is performed later right before
 * renderer emission so all request intent remains visible in plan metadata.
 */
const resolvePackages = (
  blueprint: WorkspaceBlueprint,
  osFamily: BuildkitTargetOsFamily,
): ResolvedImagePackage[] => {
  if (osFamily === "custom") {
    // Portable catalog releases opt in explicitly; other names pass through verbatim to the
    // base's package manager. Harness runtime packages (nodejs/npm) are NOT added: the contract
    // requires node in the base — and shell/dotfiles helpers cannot apply (support-checked).
    return blueprint.tooling.packages.map((request) => ({
      requestId: request.id,
      ...(request.version === undefined ? {} : { requestedVersion: request.version }),
      installPackages:
        WORKSPACE_PACKAGE_CATALOG[request.id]?.customRelease === undefined ? [request.id] : [],
    }));
  }

  // Every baked harness contributes its packages (dedup happens at render).
  const harnessPackageRequests: WorkspaceBlueprint["tooling"]["packages"] =
    imageHarnessIntegrations(resolveHarnessIntegration(blueprint)).flatMap((integration) =>
      integration.installPackages.map((id) => ({ id })),
    );
  const requests: Array<WorkspaceBlueprint["tooling"]["packages"][number]> = [
    ...blueprint.tooling.packages,
    ...harnessPackageRequests,
  ];

  if (blueprint.customization.defaultShell !== "bash") {
    requests.push({ id: blueprint.customization.defaultShell });
  }

  if (blueprint.customization.applyDotfiles && getDotfilesSource(blueprint) !== undefined) {
    requests.push({ id: "git" });

    if (blueprint.customization.dotfilesManager === "auto") {
      requests.push({ id: "chezmoi" });
      requests.push({ id: "stow" });
    }

    if (blueprint.customization.dotfilesManager === "chezmoi") {
      requests.push({ id: "chezmoi" });
    }

    if (blueprint.customization.dotfilesManager === "stow") {
      requests.push({ id: "stow" });
    }
  }

  // Caller-provided archives are extracted with `tar` and applied through the same manager
  // dispatch as a cloned repo (no git involved). Each archive carries its own manager choice.
  if (blueprint.customization.applyDotfiles && blueprint.runtime.dotfilesArchives.length > 0) {
    requests.push({ id: "tar" });
    const archiveManagers = new Set(
      blueprint.runtime.dotfilesArchives.map((archive) => archive.manager ?? "auto"),
    );
    if (archiveManagers.has("auto") || archiveManagers.has("chezmoi")) {
      requests.push({ id: "chezmoi" });
    }
    if (archiveManagers.has("auto") || archiveManagers.has("stow")) {
      requests.push({ id: "stow" });
    }
  }

  const ids = requests.map((request) => request.id);
  const unknown = unknownWorkspacePackageIds(ids);
  if (unknown.length > 0) throw new UnknownWorkspacePackageError(unknown);
  const unsupported = unsupportedWorkspacePackages(osFamily, ids);
  if (unsupported.length > 0) throw new UnsupportedWorkspacePackageError(osFamily, unsupported);
  return requests.map((request) => ({
    requestId: request.id,
    ...(request.version === undefined ? {} : { requestedVersion: request.version }),
    installPackages: [...(familyInstall(request.id, osFamily)?.packages ?? [])],
  }));
};

/**
 * Core compile planning step.
 *
 * Produces a fully concrete `ResolvedImagePlan` that renderers can consume without additional policy
 * decisions.
 *
 * Security-sensitive decisions encoded here:
 * - build vs runtime secret phase assignment
 * - dotfiles apply phase (`build` vs `runtime`)
 * - GitHub installation repository routing for runtime dotfiles auth
 */
const mapBlueprintToResolvedImagePlan = (
  blueprint: WorkspaceBlueprint,
  osFamily: BuildkitTargetOsFamily,
  platform: WorkspaceImagePlatform,
): ResolvedImagePlan => {
  const support = getBuildkitSupportForOs(blueprint, osFamily);
  if (!support.supported) {
    throw new Error(support.message);
  }

  const dotfiles = getDotfilesSource(blueprint);
  const dotfilesGitHubInstallationRepositoryId = parseGitHubInstallationRepositoryAuthRef(
    dotfiles?.authRef,
  );
  const buildSecrets =
    dotfiles?.authRef === undefined || dotfilesGitHubInstallationRepositoryId !== undefined
      ? []
      : [
          {
            id: "dotfiles_git_key",
            kind: "ssh-key" as const,
            phase: "build" as const,
            sourceRef: dotfiles.authRef,
          },
        ];
  // Mount sources have nothing to clone: no runtime clone key is baked.
  const workspaceSource = blueprint.sources.workspace;
  const runtimeSecrets =
    workspaceSource.kind !== "git" || workspaceSource.authRef === undefined
      ? []
      : [
          {
            id: "workspace_git_key",
            kind: "ssh-key" as const,
            phase: "runtime" as const,
            sourceRef: workspaceSource.authRef,
          },
        ];

  const packages = resolvePackages(blueprint, osFamily);
  for (const pkg of packages) {
    const release =
      osFamily === "custom"
        ? WORKSPACE_PACKAGE_CATALOG[pkg.requestId]?.customRelease
        : familyInstall(pkg.requestId, osFamily)?.release;
    const arch = platform === "linux/amd64" ? "x86_64" : "aarch64";
    if (release !== undefined && release.archives[arch] === undefined) {
      throw createBuildkitCompilerError(
        "unsupported-package-architecture",
        `${release.name} has no verified release for ${platform}.`,
      );
    }
  }
  return {
    blueprint,
    osFamily,
    baseImage:
      osFamily === "custom"
        ? (blueprint.target.os.baseImage ?? "")
        : usesArchlinuxArm(osFamily, platform)
          ? ARCHLINUXARM_ROOTFS
          : distroDefinitions[osFamily].baseImage,
    packageManager: osFamily === "custom" ? "none" : distroDefinitions[osFamily].packageManager,
    packages,
    customization: blueprint.customization,
    ...(dotfiles === undefined || !blueprint.customization.applyDotfiles
      ? {}
      : {
          dotfiles: {
            sourceId: dotfiles.id,
            manager: blueprint.customization.dotfilesManager,
            url: dotfiles.url,
            ...(dotfiles.ref === undefined ? {} : { ref: dotfiles.ref }),
            target: blueprint.customization.dotfilesTarget,
            bootstrap: blueprint.customization.dotfilesBootstrap,
            ...(blueprint.customization.dotfilesBootstrapCommand === undefined
              ? {}
              : {
                  bootstrapCommand: blueprint.customization.dotfilesBootstrapCommand,
                }),
            applyAt: dotfilesGitHubInstallationRepositoryId === undefined ? "build" : "runtime",
            ...(dotfilesGitHubInstallationRepositoryId === undefined
              ? dotfiles.authRef === undefined
                ? {}
                : { authSecretId: "dotfiles_git_key" }
              : {
                  githubInstallationRepositoryId: dotfilesGitHubInstallationRepositoryId,
                }),
          },
        }),
    buildSecrets,
    runtimeSecrets,
    imageEnv: {},
    runtimeEnv: {
      ...blueprint.runtime.env,
    },
  };
};

/**
 * Renders distro-specific package installation commands.
 *
 * Output is a single Dockerfile `RUN` block per package manager family so cache behavior is easy to
 * reason about. Internal packages are always merged with resolved package requests.
 */
/**
 * Custom-base package installs: no distro definition exists, so requested packages install
 * through whatever supported package manager the base image itself carries. A base with none
 * fails the build with a readable one-liner instead of a cryptic exec error.
 */
const renderCustomBasePackageInstallCommand = (
  packageList: readonly string[],
): string | undefined => {
  if (packageList.length === 0) {
    return undefined;
  }

  const quotedList = packageList.join(" ");
  // One physical line: a raw newline inside RUN would end the Dockerfile instruction.
  const script = [
    "if command -v apt-get >/dev/null 2>&1;",
    `then apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${quotedList};`,
    "elif command -v apk >/dev/null 2>&1;",
    `then apk add --no-cache ${quotedList};`,
    "elif command -v dnf >/dev/null 2>&1;",
    `then dnf -y install ${quotedList} && dnf clean all;`,
    "elif command -v pacman >/dev/null 2>&1;",
    `then pacman -Sy --noconfirm --needed ${quotedList};`,
    "else echo 'sealant: the custom base image has no supported package manager (apt/apk/dnf/pacman) — remove the extra packages or bake them into the base image.' >&2; exit 1;",
    "fi",
  ].join(" ");

  return `RUN /bin/sh -c ${shellQuote(script)}`;
};

/**
 * Custom-base contract preflight: fail the BUILD with a readable one-liner when the base is
 * missing a required tool, instead of letting a later layer die with "command not found". The
 * shell itself is checked implicitly — this RUN is the first one, so a shell-less base fails
 * right here (mapped to a readable error by the compile wrapper).
 */
const renderCustomBaseContractPreflight = (): string => {
  // One physical line: a raw newline inside RUN would end the Dockerfile instruction.
  const script = [
    `command -v git >/dev/null 2>&1 || { echo 'sealant: the custom base image has no git — the custom base contract requires git for clone/mount workspace sources.' >&2; exit 1; };`,
    `command -v node >/dev/null 2>&1 || { echo 'sealant: the custom base image has no node — the custom base contract requires Node.js for the node-based harness CLIs.' >&2; exit 1; };`,
    `command -v npm >/dev/null 2>&1 || { echo 'sealant: the custom base image has no npm — the custom base contract requires npm to install the harness CLIs.' >&2; exit 1; }`,
  ].join(" ");

  return `RUN /bin/sh -c ${shellQuote(script)}`;
};

/** What the catalog adds for this plan beyond repository packages, in request order, once each. */
const catalogExtras = (plan: ResolvedImagePlan) => {
  const family = plan.osFamily;
  const seen = new Set<string>();
  const releases = [];
  const npmGlobal = [];
  const postInstall = [];
  for (const pkg of plan.packages) {
    if (seen.has(pkg.requestId)) continue;
    seen.add(pkg.requestId);
    if (family === "custom") {
      const release = WORKSPACE_PACKAGE_CATALOG[pkg.requestId]?.customRelease;
      if (release !== undefined) releases.push(release);
      continue;
    }
    const install = familyInstall(pkg.requestId, family);
    if (install?.release !== undefined) releases.push(install.release);
    if (install?.npmGlobal !== undefined) npmGlobal.push(...install.npmGlobal);
    if (install?.postInstall !== undefined) postInstall.push(...install.postInstall);
  }
  return { releases, npmGlobal, postInstall };
};

const renderCatalogExtras = (plan: ResolvedImagePlan): string[] => {
  const { releases, npmGlobal, postInstall } = catalogExtras(plan);
  const lines: string[] = [];
  for (const release of releases) lines.push("", renderReleaseInstall(release));
  if (npmGlobal.length > 0) {
    lines.push(
      "",
      "# No repository package on this family; installed from npm beside the harnesses.",
      `RUN npm install -g ${npmGlobal.map((name) => shellQuote(name)).join(" ")}`,
    );
  }
  if (postInstall.length > 0) {
    lines.push("", "# The name the blueprint asked for, where the package installs another.");
    lines.push(`RUN ${postInstall.join(" && ")}`);
  }
  return lines;
};

/**
 * The sshd units a package may enable (Fedora's openssh-server presets sshd.service on install,
 * pulled in for its sftp-server), masked after every install: the inner sshd is gone (gateway-spec
 * §4.1), and a systemd boot of the image must start none. Masked by link, which needs no
 * `systemctl`; the standalone sftp-server stays.
 */
export const SSHD_UNITS_MASKED = [
  "sshd.service",
  "sshd.socket",
  "sshd@.service",
  "sshd-keygen.target",
  "sshd-keygen@.service",
] as const;

const maskSshdUnits = [
  "mkdir -p /etc/systemd/system",
  `for unit in ${SSHD_UNITS_MASKED.join(" ")}; do rm -f /etc/systemd/system/*.wants/"$unit" && ln -sfn /dev/null /etc/systemd/system/"$unit"; done`,
].join(" && ");

const installPackageList = (plan: ResolvedImagePlan): readonly string[] => {
  if (plan.osFamily === "custom") throw new Error("Custom bases have no shared package list.");
  const distro = distroDefinitions[plan.osFamily];
  const extras = catalogExtras(plan);
  return normalizeInstallPackages([
    ...distro.internalPackages,
    ...releaseInstallPackages(plan.osFamily, extras.releases),
    // `socat` (and any other relay deps) are always installed: `sealantd boot` is the mandatory
    // PID-1 entrypoint and its control socket is bridged to the host over a `docker exec` relay.
    ...distro.sealantdPackages,
    ...plan.packages.flatMap((pkg) => pkg.installPackages),
  ]);
};

const ubuntuPackageCommands = (
  plan: ResolvedImagePlan,
  npm: "distribution" | "provided" = "distribution",
): readonly string[] => [
  "apt-get update",
  `DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ${installPackageList(
    plan,
  )
    .filter((pkg) => npm === "distribution" || pkg !== "npm")
    .join(" ")}`,
];

const nixPackageCommands = (plan: ResolvedImagePlan): readonly string[] => [
  `nix profile add --profile ${NIX_PROFILE} --priority 6 --accept-flake-config --extra-experimental-features 'nix-command flakes' \\`,
  `    ${installPackageList(plan)
    .map((pkg) => shellQuote(`nixpkgs#${pkg}`))
    .join(" ")} && \\`,
  "    nix --extra-experimental-features 'nix-command flakes' profile list > /dev/null",
];

const renderPackageInstallCommand = (plan: ResolvedImagePlan): string => {
  if (plan.osFamily === "custom") {
    throw new Error("Custom-base plans render through renderCustomBasePackageInstallCommand.");
  }

  const packageList = installPackageList(plan);

  if (plan.packageManager === "dnf") {
    return [
      "RUN --mount=type=cache,target=/var/cache/dnf \\",
      "    dnf -y upgrade --refresh && \\",
      `    dnf -y install ${packageList.join(" ")} && \\`,
      "    dnf clean all && \\",
      `    ${maskSshdUnits}`,
    ].join("\n");
  }

  if (plan.packageManager === "pacman") {
    return [
      "RUN sed -i 's/^DownloadUser/#DownloadUser/' /etc/pacman.conf",
      "RUN --mount=type=cache,target=/var/cache/pacman/pkg \\",
      // The `|| true` covers the cache clean only. Written as `a && b && c || true` it covered
      // the whole chain: a package that pacman could not find passed the step, and the build died
      // steps later on a missing `npm` (Arch Linux ARM, 2026-09-21). A mirror that stalls on a
      // signature fails the transaction; it runs again from the next mirror (`./pacman.ts`).
      `    ${renderPacmanWithMirrorFallback(
        `pacman -Syu --noconfirm && pacman -S --noconfirm --needed ${packageList.join(" ")}`,
      )} && \\`,
      `    ${maskSshdUnits} && \\`,
      "    { pacman -Scc --noconfirm || true; }",
    ].join("\n");
  }

  if (plan.packageManager === "apt") {
    // `sharing=locked` because dpkg/apt cannot tolerate concurrent access to its caches the way
    // dnf/pacman can; docker-clean is removed so the cache mount actually retains .debs across
    // builds instead of apt deleting them after every install.
    return [
      "RUN --mount=type=cache,target=/var/cache/apt,sharing=locked \\",
      "    --mount=type=cache,target=/var/lib/apt,sharing=locked \\",
      "    rm -f /etc/apt/apt.conf.d/docker-clean && \\",
      ...ubuntuPackageCommands(plan).map((command) => `    ${command} && \\`),
      `    ${maskSshdUnits}`,
    ].join("\n");
  }

  return [
    `RUN ${nixPackageCommands(plan).join("\n")}`,
    // The nix image has no /lib64/ld-linux-*: every binary in it names a loader inside the store.
    // A harness's native binary (codex, claude, opencode) names the FHS loader path and cannot
    // start without it, though npm installs it without complaint. Linking glibc's loader into the
    // FHS paths makes those binaries run; the loader then finds libc beside itself in the store.
    // Verified on the nix image on 2026-09-20: all three harnesses ran only after this.
    "RUN set -eu; \\",
    "    glibc=\"$(nix --extra-experimental-features 'nix-command flakes' eval --raw --accept-flake-config nixpkgs#glibc.outPath)\"; \\",
    "    nix --extra-experimental-features 'nix-command flakes' build --no-link --accept-flake-config nixpkgs#glibc.out; \\",
    '    loader="$(ls "$glibc"/lib/ld-linux-*.so.* | head -n 1)"; \\',
    "    mkdir -p /lib /lib64; \\",
    '    ln -sf "$loader" "/lib/$(basename "$loader")"; \\',
    '    ln -sf "$loader" "/lib64/$(basename "$loader")"',
    // The harness installs below run what they put in /usr/local/bin (`pi --version`), which
    // nixos/nix's PATH lacks until the later prepend every family gets.
    "ENV PATH=/usr/local/bin:$PATH",
  ].join("\n");
};

/**
 * Renders the harness install layers: one `RUN` per baked harness (plus the blueprint's own when
 * not baked), in a stable order, so one harness's release never busts another's layer cache.
 *
 * Nix images rewrite plain `npm install -g ...` commands to include `--prefix /usr/local` to avoid
 * relying on npm global locations that can be awkward in nix-based containers. A harness's native
 * binary needs the FHS loader link the package layer makes (see renderPackageInstallCommand).
 */
const harnessInstallCommands = (
  plan: ResolvedImagePlan,
  target: "container" | "native" = "container",
): readonly string[] => {
  const integrations = imageHarnessIntegrations(resolveHarnessIntegration(plan.blueprint));
  return integrations.map((integration) => {
    if (plan.osFamily === "nix" || target === "native") {
      const npmInstallGlobalPattern = /^npm\s+install\s+-g\s+(.+)$/;
      const match = npmInstallGlobalPattern.exec(integration.installCommand);
      if (match !== null) {
        // Boat preinstalls some CLIs outside this npm prefix. Replace those links deliberately.
        return `npm install -g --prefix /usr/local${target === "native" ? " --force" : ""} ${match[1]}`;
      }
    }
    return integration.installCommand;
  });
};

const renderHarnessInstallCommand = (plan: ResolvedImagePlan): string =>
  harnessInstallCommands(plan)
    .map((command) => `RUN ${command}`)
    .join("\n");

/**
 * JSON encoding of a single lifecycle step for the `SEALANT_LIFECYCLE_*_JSON` / `SEALANT_FOREGROUND_RUN_JSON`
 * env contract consumed by `sealantd boot` (`crates/sealantd/src/boot/config.rs`).
 *
 * The shape deliberately mirrors `blueprint.lifecycle.setup[n]` so the Rust loader can deserialize
 * it 1:1: `run`, `shell` (`sh` | `bash`), and an optional `workingDirectory`. `boot` resolves the
 * concrete shell binary and a missing `workingDirectory` to `SEALANT_WORKING_DIRECTORY`.
 */
interface BootLifecycleStepJson {
  readonly run: string;
  readonly shell: "sh" | "bash";
  readonly workingDirectory?: string;
}

const toBootLifecycleStepJson = (
  step: WorkspaceBlueprint["lifecycle"]["setup"][number],
): BootLifecycleStepJson => {
  return {
    run: step.run,
    shell: step.shell,
    ...(step.workingDirectory === undefined ? {} : { workingDirectory: step.workingDirectory }),
  };
};

/**
 * Renders an ordered `ENV` block from key/value pairs.
 *
 * Single Dockerfile `ENV` instruction with backslash-continued lines so the layer is cache-stable
 * and the diff stays readable. Every value is shell-quoted via {@link shellQuote} so JSON payloads
 * (double quotes, brackets) and arbitrary command strings survive Docker's env parsing intact.
 */
const renderEnvBlock = (entries: ReadonlyArray<readonly [string, string]>): string => {
  return entries
    .map(([key, value], index) => {
      const prefix = index === 0 ? "ENV " : "    ";
      const suffix = index === entries.length - 1 ? "" : " \\";
      return `${prefix}${key}=${shellQuote(value)}${suffix}`;
    })
    .join("\n");
};

/**
 * Renders the build-static `ENV SEALANT_*` block consumed by the `sealantd boot` PID-1 supervisor.
 *
 * These were previously baked inline as shell literals by the deleted bash entrypoint
 * (`renderWorkspaceEntrypoint`). The clean-cut design promotes every build-time-static value to an
 * image `ENV` so it reaches `boot` through the same `std::env` surface as the run-dynamic vars the
 * Docker runtime adapter injects with `docker run -e`. No new contract is invented here — these are
 * the exact keys `crates/sealantd/src/boot/config.rs` reads.
 *
 * Ordering of emission:
 * - always: os family, workspace/working roots, shell + sshd paths, control socket, harness banner +
 *   launch command, the (possibly empty) lifecycle setup/startup JSON arrays.
 * - conditional: `SEALANT_FOREGROUND_RUN_JSON` when startup foreground is a literal command.
 * - conditional: `SEALANT_DOTFILES_RUNTIME_APPLY=1` + the `SEALANT_DOTFILES_*` block when planning
 *   chose runtime apply (GitHub-installation-backed dotfiles). Build-time dotfiles stay a `RUN`
 *   layer (see `renderDotfilesStep`) and emit no boot env.
 */
const staticBootEntries = (plan: ResolvedImagePlan): ReadonlyArray<readonly [string, string]> => {
  // Custom bases guarantee a POSIX shell and nothing more: every shell path degrades to /bin/sh
  // (support checks reject non-default shells), and the sshd path keeps the conventional
  // location for the env contract's sake.
  const shellPaths =
    plan.osFamily === "custom"
      ? { bash: "/bin/sh", zsh: "/bin/sh", fish: "/bin/sh" }
      : distroDefinitions[plan.osFamily].shellPaths;
  const sshdPath =
    plan.osFamily === "custom" ? "/usr/sbin/sshd" : distroDefinitions[plan.osFamily].sshdPath;
  const loginShellPath = shellPaths[plan.customization.defaultShell];

  const setupJson = JSON.stringify(plan.blueprint.lifecycle.setup.map(toBootLifecycleStepJson));
  const startupJson = JSON.stringify(
    plan.blueprint.lifecycle.startup.steps.map(toBootLifecycleStepJson),
  );

  // Harness identity (SEALANT_HARNESS_BANNER / SEALANT_HARNESS_LAUNCH_COMMAND) is deliberately
  // NOT baked here: one image carries every supported harness, so the docker runtime adapter
  // injects those at launch from the blueprint.
  const entries: Array<[string, string]> = [
    ["SEALANT_OS_FAMILY", plan.osFamily],
    ["SEALANT_WORKSPACE_ROOT", plan.blueprint.runtime.workspaceRoot],
    ["SEALANT_WORKING_DIRECTORY", plan.blueprint.runtime.workingDirectory],
    ["SEALANT_LOGIN_SHELL_PATH", loginShellPath],
    ["SEALANT_BASH_SHELL_PATH", shellPaths.bash],
    ["SEALANT_SSHD_PATH", sshdPath],
    ["SEALANT_CONTROL_SOCKET", sealantdControlSocketPath],
    ["SEALANT_LIFECYCLE_SETUP_JSON", setupJson],
    ["SEALANT_LIFECYCLE_STARTUP_JSON", startupJson],
  ];

  const foreground = plan.blueprint.lifecycle.startup.foreground;
  if (foreground.kind === "command") {
    entries.push([
      "SEALANT_FOREGROUND_RUN_JSON",
      JSON.stringify(toBootLifecycleStepJson(foreground)),
    ]);
  }

  if (plan.dotfiles !== undefined && plan.dotfiles.applyAt === "runtime") {
    // No ref env means boot clones the remote's default branch.
    const refEntries: Array<[string, string]> =
      plan.dotfiles.ref === undefined ? [] : [["SEALANT_DOTFILES_REPO_REF", plan.dotfiles.ref]];
    entries.push(
      ["SEALANT_DOTFILES_RUNTIME_APPLY", "1"],
      ["SEALANT_DOTFILES_REPO_URL", plan.dotfiles.url],
      ...refEntries,
      ["SEALANT_DOTFILES_MANAGER", plan.dotfiles.manager],
      ["SEALANT_DOTFILES_TARGET", plan.dotfiles.target],
      ["SEALANT_DOTFILES_BOOTSTRAP", plan.dotfiles.bootstrap ? "1" : "0"],
      ["SEALANT_DOTFILES_BOOTSTRAP_COMMAND", plan.dotfiles.bootstrapCommand ?? "./install.sh"],
    );
    if (plan.dotfiles.githubInstallationRepositoryId !== undefined) {
      entries.push([
        "SEALANT_DOTFILES_GITHUB_INSTALLATION_REPOSITORY_ID",
        plan.dotfiles.githubInstallationRepositoryId,
      ]);
    }
  }

  return entries;
};

const renderBootEnv = (plan: ResolvedImagePlan): string => renderEnvBlock(staticBootEntries(plan));

/**
 * Renders the optional Dockerfile layer that applies dotfiles during image build.
 *
 * This is used only when `plan.dotfiles.applyAt === "build"`. Runtime apply uses entrypoint logic
 * instead so auth can be supplied at launch time.
 */
const dotfilesInstallCommand = (plan: ResolvedImagePlan): string | undefined => {
  if (plan.dotfiles === undefined || plan.dotfiles.applyAt !== "build") {
    return undefined;
  }

  const sourceParentDirectory = "/root/.local/share";
  const sourceDirectory = "/root/.local/share/chezmoi";
  const targetDirectory = plan.dotfiles.target === "config" ? "/root/.config" : "/root";
  const applyCommand = [
    `DOTFILES_MANAGER=${shellQuote(plan.dotfiles.manager)}`,
    `DOTFILES_TARGET=${shellQuote(plan.dotfiles.target)}`,
    `DOTFILES_BOOTSTRAP=${shellQuote(plan.dotfiles.bootstrap ? "1" : "0")}`,
    `DOTFILES_BOOTSTRAP_COMMAND=${shellQuote(plan.dotfiles.bootstrapCommand ?? "./install.sh")}`,
    `DOTFILES_SOURCE_DIR=${shellQuote(sourceDirectory)}`,
    `DOTFILES_TARGET_DIR=${shellQuote(targetDirectory)}`,
    'if [ "$DOTFILES_MANAGER" = "auto" ]; then',
    '  if [ -f "$DOTFILES_SOURCE_DIR/.chezmoi.toml" ] || [ -f "$DOTFILES_SOURCE_DIR/.chezmoi.yaml" ] || [ -f "$DOTFILES_SOURCE_DIR/.chezmoi.json" ] || [ -f "$DOTFILES_SOURCE_DIR/.chezmoiexternal.toml" ] || ls "$DOTFILES_SOURCE_DIR"/dot_* >/dev/null 2>&1; then',
    '    DOTFILES_MANAGER="chezmoi"',
    '  elif [ -f "$DOTFILES_SOURCE_DIR/.stow-global-ignore" ] || [ -f "$DOTFILES_SOURCE_DIR/install.sh" ]; then',
    '    DOTFILES_MANAGER="stow"',
    "  else",
    '    DOTFILES_MANAGER="copy"',
    "  fi",
    "fi",
    'if [ "$DOTFILES_MANAGER" != "copy" ]; then',
    '  DOTFILES_TARGET_DIR="/root"',
    "fi",
    'case "$DOTFILES_MANAGER" in',
    "  chezmoi)",
    '    HOME=/root chezmoi init --source="$DOTFILES_SOURCE_DIR"',
    "    HOME=/root chezmoi apply",
    "    ;;",
    "  stow)",
    '    if [ "$DOTFILES_BOOTSTRAP" = "1" ]; then',
    '      ( cd "$DOTFILES_SOURCE_DIR" && /bin/bash -lc "$DOTFILES_BOOTSTRAP_COMMAND" )',
    "    else",
    '      DOTFILES_STOW_PACKAGES=""',
    '      for package_dir in "$DOTFILES_SOURCE_DIR"/*; do',
    '        [ -d "$package_dir" ] || continue',
    '        package_name="$(basename "$package_dir")"',
    '        case "$package_name" in .* ) continue ;; esac',
    '        DOTFILES_STOW_PACKAGES="$DOTFILES_STOW_PACKAGES $package_name"',
    "      done",
    '      if [ -n "$DOTFILES_STOW_PACKAGES" ]; then',
    '        ( cd "$DOTFILES_SOURCE_DIR" && stow -t "$DOTFILES_TARGET_DIR" $DOTFILES_STOW_PACKAGES )',
    "      fi",
    "    fi",
    "    ;;",
    "  copy)",
    '    mkdir -p "$DOTFILES_TARGET_DIR"',
    '    ( cd "$DOTFILES_SOURCE_DIR" && tar --exclude=.git -cf - . ) | ( cd "$DOTFILES_TARGET_DIR" && tar -xf - )',
    "    ;;",
    "  *)",
    '    printf "%s\\n" "Unsupported dotfiles manager: $DOTFILES_MANAGER" >&2',
    "    exit 1",
    "    ;;",
    "esac",
  ].join("\n");

  // No ref means the remote's default branch — `--branch` would also reject commit SHAs.
  const branchArguments =
    plan.dotfiles.ref === undefined ? "" : `--branch ${shellQuote(plan.dotfiles.ref)} `;
  const cloneCommand =
    plan.dotfiles.authSecretId === undefined
      ? [
          `mkdir -p ${shellQuote(sourceParentDirectory)}`,
          `rm -rf ${shellQuote(sourceDirectory)}`,
          `git clone --depth=1 ${branchArguments}${shellQuote(plan.dotfiles.url)} ${shellQuote(sourceDirectory)}`,
          `/bin/bash -lc ${shellQuote(applyCommand)}`,
        ].join(" && ")
      : [
          `mkdir -p ${shellQuote(sourceParentDirectory)}`,
          `rm -rf ${shellQuote(sourceDirectory)}`,
          `GIT_SSH_COMMAND='ssh -i /run/sealant/dotfiles_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=no' git clone --depth=1 ${branchArguments}${shellQuote(plan.dotfiles.url)} ${shellQuote(sourceDirectory)}`,
          `/bin/bash -lc ${shellQuote(applyCommand)}`,
        ].join(" && ");
  return cloneCommand;
};

const renderDotfilesStep = (plan: ResolvedImagePlan): string | undefined => {
  const cloneCommand = dotfilesInstallCommand(plan);
  if (cloneCommand === undefined || plan.dotfiles === undefined) return undefined;
  const mountPrefix =
    plan.dotfiles.authSecretId === undefined
      ? "RUN "
      : "RUN --mount=type=secret,id=dotfiles_git_key,target=/run/sealant/dotfiles_key,required=true \\\n    ";

  return `${mountPrefix}${cloneCommand}`;
};

/**
 * The pinned upstream chezmoi release baked into distros whose archive does not package it
 * (currently Ubuntu 24.04 — chezmoi enters the Ubuntu archive only at 26.10). The binary is
 * static Go, fetched over TLS and checksum-verified per architecture, so the layer is exactly as
 * deterministic as a distro package install.
 */
const chezmoiRelease = {
  version: "2.72.0",
  sha256: {
    amd64: "0d6665b96c527d57fdc562bf19e808f80f48c2d977062c03e3e65c6b09eafbce",
    arm64: "e79a27621256390f03166d3965e6a1946f983a096c4d90f02c43d2aa5b563728",
  },
};

/** Whether the plan's dotfiles can invoke chezmoi (explicitly or through auto-detection). */
const planWantsChezmoi = (plan: ResolvedImagePlan): boolean => {
  if (
    plan.dotfiles !== undefined &&
    (plan.dotfiles.manager === "auto" || plan.dotfiles.manager === "chezmoi")
  ) {
    return true;
  }
  return (
    plan.blueprint.customization.applyDotfiles &&
    plan.blueprint.runtime.dotfilesArchives.some(
      (archive) => (archive.manager ?? "auto") === "auto" || archive.manager === "chezmoi",
    )
  );
};

/**
 * Renders the checksum-verified chezmoi install for distros without an archive package. The
 * `chezmoi` packageMap entry on those distros installs the prerequisites (curl + CA roots), so
 * this step always runs after the package layer.
 */
const chezmoiInstallCommands = (plan: ResolvedImagePlan): readonly string[] | undefined => {
  if (plan.osFamily !== "ubuntu" || !planWantsChezmoi(plan)) {
    return undefined;
  }
  const { version, sha256 } = chezmoiRelease;
  return [
    "set -e; \\",
    '    arch="$(dpkg --print-architecture)"; \\',
    '    case "$arch" in \\',
    `      amd64) sha=${sha256.amd64} ;; \\`,
    `      arm64) sha=${sha256.arm64} ;; \\`,
    '      *) echo "unsupported architecture for chezmoi: $arch" >&2; exit 1 ;; \\',
    "    esac; \\",
    `    curl -fsSL -o /tmp/chezmoi.tar.gz "https://github.com/twpayne/chezmoi/releases/download/v${version}/chezmoi_${version}_linux_\${arch}.tar.gz"; \\`,
    '    echo "$sha  /tmp/chezmoi.tar.gz" | sha256sum -c -; \\',
    "    tar -xzf /tmp/chezmoi.tar.gz -C /usr/local/bin chezmoi; \\",
    "    chmod 755 /usr/local/bin/chezmoi; \\",
    "    rm /tmp/chezmoi.tar.gz",
  ];
};

const renderChezmoiInstallStep = (plan: ResolvedImagePlan): string | undefined => {
  const commands = chezmoiInstallCommands(plan);
  return commands === undefined ? undefined : `RUN ${commands.join("\n")}`;
};

/**
 * Renders the full Containerfile used for Docker build.
 *
 * This is now a thin per-distro template: it installs packages + every baked harness, configures the login
 * shell, `COPY --from`'s the `sealantd` binary, emits the build-static `ENV SEALANT_*` block, and
 * sets `ENTRYPOINT ["sealantd", "boot"]`. All container orchestration that the deleted bash
 * entrypoint performed (workspace prep, clone, ssh bring-up, runtime dotfiles, lifecycle, harness
 * supervision) now lives in the `sealantd boot` PID-1 supervisor, configured entirely via the
 * `SEALANT_*` env contract (build-static here, run-dynamic via the Docker runtime adapter).
 *
 * Ordering is intentional:
 * - package and harness installs first to maximize layer cache reuse
 * - the person layout right after them, so a sealantd pin bump does not rerun its installs
 * - shell configuration, then the `sealantd` binary copy
 * - optional build-time dotfiles `RUN` layer near the end because it can be highly variable
 * - the boot `ENV` block + `ENTRYPOINT` last so config changes do not bust earlier cache layers
 */
/**
 * The custom-base Containerfile: an arbitrary caller-supplied base, overlaid with ONLY the
 * sealantd supervisor (+ its static socat relay, vendored in the sealantd image), the harness
 * CLIs via npm, requested portable releases or packages through the base's own package manager, git's
 * `safe.directory = *` for the person layout, and the image probe. No distro package installs, no shell reconfiguration — the contract (see the SDK README's
 * "Custom base images") is: any Linux base, amd64/arm64, with a POSIX shell; node + npm for the
 * node-based harness CLIs; git for clone/mount workspace sources.
 *
 * `COPY --chmod` is used instead of a chmod RUN so nothing here assumes coreutils in the base.
 */
const renderCustomBaseContainerfile = (plan: ResolvedImagePlan, images: BakedImages): string => {
  const releases = catalogExtras(plan).releases;
  const packageInstallStep = renderCustomBasePackageInstallCommand(
    normalizeInstallPackages([
      ...plan.packages.flatMap((pkg) => pkg.installPackages),
      ...(releases.length === 0 ? [] : ["curl", "ca-certificates", "tar", "coreutils"]),
    ]),
  );

  return [
    "# syntax=docker/dockerfile:1.7",
    `FROM ${plan.baseImage}`,
    "",
    renderCustomBaseContractPreflight(),
    ...(packageInstallStep === undefined ? [] : ["", packageInstallStep]),
    ...renderCatalogExtras(plan),
    "",
    renderHarnessInstallCommand(plan),
    "",
    // sealantd is the mandatory PID-1 entrypoint; socat is its host<->control-socket relay.
    // Both are fully static binaries vendored in the sealantd image, so any Linux base can host
    // them without package-manager involvement.
    `COPY --chmod=755 --from=${images.sealantd} /usr/local/bin/sealantd /usr/local/bin/sealantd`,
    `COPY --chmod=755 --from=${images.sealantd} /usr/local/bin/socat /usr/local/bin/socat`,
    // Not every base has /usr/local/bin on PATH (nixos/nix ships only its profile dirs), and
    // everything we bake lands there: in-container name lookups (docker, socat, sealantd's own
    // manager detection) must resolve regardless of the base's PATH. The ENTRYPOINT is absolute
    // for the same reason — exec-form bare names resolve against the image PATH at container
    // init, before any shell profile runs.
    "ENV PATH=/usr/local/bin:$PATH",
    ...(plan.blueprint.tooling.services?.docker?.enabled === true
      ? [
          "",
          `COPY --chmod=755 --from=${images.dockerCli} /usr/local/bin/docker /usr/local/bin/docker`,
          `COPY --chmod=755 --from=${images.dockerCli} /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose`,
        ]
      : []),
    ...(plan.blueprint.sources.workspace.kind === "mount"
      ? [
          "",
          `RUN git config --system --add safe.directory ${shellQuote(
            plan.blueprint.runtime.workingDirectory,
          )}`,
        ]
      : []),
    "",
    // The person layout's git trust, as the managed families carry it: the probe can say a custom
    // base runs one user per person, and then the worktree is not root's. A base that builds as a
    // user who cannot write /etc builds on; its probe finds git trusting no foreign worktree
    // (`git-safe-directory`), so it never runs the layout.
    `RUN ${GIT_SAFE_DIRECTORY_ANY} || echo 'sealant: /etc/gitconfig could not be written; git trusts only repositories its user owns.' >&2`,
    "",
    // Whatever the custom base carries decides; the probe records it and never fails the build.
    renderImageProbeStep({ require: false }),
    "",
    renderBootEnv(plan),
    "",
    "WORKDIR /workspace",
    'ENTRYPOINT ["/usr/local/bin/sealantd", "boot"]',
    "",
  ].join("\n");
};

const renderContainerfile = (
  plan: ResolvedImagePlan,
  platform: WorkspaceImagePlatform,
  images: BakedImages,
): string => {
  if (plan.osFamily === "custom") {
    return renderCustomBaseContainerfile(plan, images);
  }

  const distro = distroDefinitions[plan.osFamily];
  const shellPath = distro.shellPaths[plan.customization.defaultShell];
  const dotfilesStep = renderDotfilesStep(plan);
  const chezmoiInstallStep = renderChezmoiInstallStep(plan);
  const harnessInstallStep = renderHarnessInstallCommand(plan);
  const dockerService = plan.blueprint.tooling.services?.docker?.enabled === true;
  const personLayoutFamily = isPersonLayoutFamily(plan.osFamily) ? plan.osFamily : undefined;

  return [
    "# syntax=docker/dockerfile:1.7",
    renderBase(plan, platform),
    "",
    renderPackageInstallCommand(plan),
    ...renderCatalogExtras(plan),
    ...(chezmoiInstallStep === undefined ? [] : ["", chezmoiInstallStep]),
    "",
    harnessInstallStep,
    // The person layout comes right after the harnesses: a change to its packages reruns neither
    // the OS upgrade nor a harness install, and a sealantd pin bump (below) does not rerun it.
    ...(personLayoutFamily === undefined
      ? []
      : [
          "",
          renderPersonLayoutSteps({
            family: personLayoutFamily,
            dockerService,
          }),
        ]),
    "",
    `RUN usermod -s ${shellQuote(shellPath)} root`,
    "",
    // The sealantd binary is the mandatory PID-1 entrypoint. We bake it in from the public GHCR
    // image via a multi-stage `COPY --from` so we inherit its multi-arch (amd64+arm64) binary
    // without bundling a local build context.
    `COPY --from=${images.sealantd} /usr/local/bin/sealantd /usr/local/bin/sealantd`,
    "RUN chmod 755 /usr/local/bin/sealantd",
    // /usr/local/bin (sealantd, the docker CLI below) must be reachable by name on every family.
    // Redundant where the base already has it, and on nix, whose package step prepends it for the
    // harness installs. The ENTRYPOINT is absolute for the same reason: exec-form bare names
    // resolve against the image PATH at container init.
    "ENV PATH=/usr/local/bin:$PATH",
    ...(plan.blueprint.tooling.services?.docker?.enabled === true
      ? [
          "",
          `COPY --from=${images.dockerCli} /usr/local/bin/docker /usr/local/bin/docker`,
          `COPY --from=${images.dockerCli} /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose`,
          "RUN chmod 755 /usr/local/bin/docker /usr/local/libexec/docker/cli-plugins/docker-compose",
        ]
      : []),
    // Mount-sourced workspaces bind a HOST-owned directory as the working directory; its uid
    // differs from the container user, which trips git's dubious-ownership check and would make
    // every git command fail. Trusting the fixed working directory keeps exec/record semantics
    // identical to clone-based workspaces. (Clone images stay byte-identical: no step emitted.)
    ...(plan.blueprint.sources.workspace.kind === "mount"
      ? [
          "",
          `RUN git config --system --add safe.directory ${shellQuote(
            plan.blueprint.runtime.workingDirectory,
          )}`,
        ]
      : []),
    ...(dotfilesStep === undefined ? [] : ["", dotfilesStep]),
    ...(distro.boot === undefined
      ? []
      : [
          "",
          `COPY --chmod=755 <<'SEALANT_BOOT' ${distro.boot.path}`,
          ...distro.boot.script,
          "SEALANT_BOOT",
        ]),
    "",
    // A managed family's image fails its build here rather than ship without the person layout.
    renderImageProbeStep({ require: personLayoutFamily !== undefined }),
    "",
    renderBootEnv(plan),
    "",
    "WORKDIR /workspace",
    distro.boot === undefined
      ? 'ENTRYPOINT ["/usr/local/bin/sealantd", "boot"]'
      : `ENTRYPOINT ["${distro.boot.path}"]`,
    "",
  ].join("\n");
};

/**
 * Materializes a temporary BuildKit context directory and writes all generated inputs.
 *
 * Artifacts written here are the build input (`Containerfile`) and metadata outputs
 * (`resolved-image-plan.json`, `buildkit-spec.json`) consumed by downstream systems. The old
 * generated `entrypoint.sh` is gone: the container's PID 1 is now the baked-in `sealantd boot`
 * binary, configured via the `ENV SEALANT_*` block in the Containerfile.
 */
const writeBuildContext = async (
  plan: ResolvedImagePlan,
  containerfile: string,
  platform: WorkspaceImagePlatform,
  contextFiles: readonly ContainerfileContextFile[] = [],
) => {
  const contextDirectory = await mkdtemp(join(tmpdir(), `sealant-buildkit-${plan.osFamily}-`));
  const containerfilePath = join(contextDirectory, "Containerfile");
  const imagePlanPath = join(contextDirectory, "resolved-image-plan.json");
  const buildSpecPath = join(contextDirectory, "buildkit-spec.json");
  const imageTarPath = join(contextDirectory, "workspace-image.tar");
  const imageReference = `${defaultImageNameForBlueprint(plan.blueprint, plan.osFamily)}:latest`;
  const spec: BuildkitBuildSpec = {
    contextDirectory,
    containerfilePath,
    imageReference,
    push: false,
    secrets: plan.buildSecrets.map((secret) => ({
      id: secret.id,
      sourceRef: secret.sourceRef,
    })),
    buildArgs: {},
  };

  await mkdir(dirname(containerfilePath), { recursive: true });
  await writeFile(containerfilePath, containerfile, "utf8");
  if (usesArchlinuxArm(plan.osFamily, platform)) {
    await writeFile(
      join(contextDirectory, ARCHLINUXARM_KEY_FILE),
      ARCHLINUXARM_BUILDER_KEY,
      "utf8",
    );
  }
  for (const file of contextFiles) {
    await writeFile(join(contextDirectory, file.name), file.content);
  }
  await writeFile(imagePlanPath, `${JSON.stringify(plan, null, 2)}\n`, "utf8");
  await writeFile(buildSpecPath, `${JSON.stringify(spec, null, 2)}\n`, "utf8");

  return {
    contextDirectory,
    containerfilePath,
    imagePlanPath,
    buildSpecPath,
    imageTarPath,
    spec,
  };
};

/** Prefix of every compile's scratch directory, directly under the OS temp directory. */
export const BUILD_CONTEXT_PREFIX = "sealant-buildkit-";

const isBuildContextDirectory = (directory: string, tmpDirectory: string): boolean =>
  dirname(directory) === tmpDirectory && basename(directory).startsWith(BUILD_CONTEXT_PREFIX);

/**
 * Deletes one compile's scratch directory: the Containerfile, the plan/spec JSON, and (with the
 * tarball transport) the `docker save` output — ~800 MB per build, which is why a leak here fills a
 * disk in weeks. Refuses anything that is not a `sealant-buildkit-*` directory directly under the
 * OS temp directory, so a corrupted path can never turn into `rm -rf` of something else. Missing
 * directories count as removed. Returns false only when the path was refused.
 */
export const removeBuildContext = async (
  contextDirectory: string,
  tmpDirectory: string = tmpdir(),
): Promise<boolean> => {
  if (!isBuildContextDirectory(contextDirectory, tmpDirectory)) return false;
  await rm(contextDirectory, { recursive: true, force: true });
  return true;
};

/**
 * The scratch directory a compile result was produced in, recovered from its artifact paths (the
 * result schema carries no context path of its own). Undefined for results that did not come from
 * this compiler — a custom compiler's artifacts live wherever it put them.
 */
export const buildContextDirectoryOf = (
  build: {
    readonly artifacts: ReadonlyArray<{
      readonly name?: string;
      readonly path?: string | undefined;
    }>;
  },
  tmpDirectory: string = tmpdir(),
): string | undefined => {
  for (const artifact of build.artifacts) {
    if (artifact.path === undefined) continue;
    const directory = dirname(artifact.path);
    if (isBuildContextDirectory(directory, tmpDirectory)) return directory;
  }
  return undefined;
};

export interface StaleBuildContextSweep {
  readonly removed: number;
  readonly reclaimedBytes: number;
}

/**
 * Removes every `sealant-buildkit-*` directory under the OS temp directory whose last modification
 * is older than `olderThanMs`. Contexts are deleted as soon as their build is published (or fails),
 * so anything old enough to match here is a leftover: a worker that died mid-build, or a build
 * from before contexts were cleaned up at all. A build in flight is safe under any threshold longer
 * than a build takes — its directory was written when the build started.
 */
export const sweepStaleBuildContexts = async (input: {
  readonly olderThanMs: number;
  readonly now?: number;
  readonly tmpDirectory?: string;
}): Promise<StaleBuildContextSweep> => {
  const tmpDirectory = input.tmpDirectory ?? tmpdir();
  const cutoff = (input.now ?? Date.now()) - input.olderThanMs;
  let removed = 0;
  let reclaimedBytes = 0;
  const entries = await readdir(tmpDirectory, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(BUILD_CONTEXT_PREFIX)) continue;
    const directory = join(tmpDirectory, entry.name);
    const directoryStat = await stat(directory).catch(() => undefined);
    if (directoryStat === undefined || directoryStat.mtimeMs > cutoff) continue;
    const files = await readdir(directory).catch(() => []);
    let bytes = 0;
    for (const file of files) {
      const fileStat = await stat(join(directory, file)).catch(() => undefined);
      if (fileStat?.isFile()) bytes += fileStat.size;
    }
    if (await removeBuildContext(directory, tmpDirectory)) {
      removed += 1;
      reclaimedBytes += bytes;
    }
  }
  return { removed, reclaimedBytes };
};

/**
 * Executes Docker build + save for the compiled BuildKit spec.
 *
 * We call `docker save` immediately after build so consumers can move a single OCI tarball artifact
 * across process boundaries without requiring local image state persistence.
 */
const buildImageTarball = async (
  spec: BuildkitBuildSpec,
  imageTarPath: string | undefined,
  commandRunner: BuildkitCommandRunner,
  plan: ResolvedImagePlan,
  platform: WorkspaceImagePlatform,
  build: Pick<
    BuildkitCompilerOptions,
    "onProgress" | "stallTimeoutMs" | "cacheDirectory" | "signal"
  > & { readonly planHash?: string } = {},
) => {
  // One cache per image name: images of one family share their base and package steps.
  const imageName = spec.imageReference.replace(/:[^:/]*$/, "");
  const cacheArgs =
    build.cacheDirectory === undefined
      ? []
      : [
          "--cache-from",
          `type=local,src=${join(build.cacheDirectory, imageName)}`,
          "--cache-to",
          `type=local,dest=${join(build.cacheDirectory, imageName)},mode=max`,
        ];
  const buildArgs = [
    "build",
    // Plain progress: one line per step and its output, as it happens. It is what the progress
    // tracker reads, and the same text the error carries when the build fails.
    "--progress=plain",
    "--file",
    spec.containerfilePath,
    ...spec.secrets.flatMap((secret) => ["--secret", `id=${secret.id},src=${secret.sourceRef}`]),
    ...Object.entries(spec.buildArgs).flatMap(([key, value]) => ["--build-arg", `${key}=${value}`]),
    ...platformArgs(buildPlatformOf({ osFamily: plan.osFamily, platform })),
    ...cacheArgs,
    ...(build.planHash === undefined ? [] : ["--label", `${PLAN_HASH_LABEL}=${build.planHash}`]),
    "--tag",
    spec.imageReference,
    spec.contextDirectory,
  ];
  const progress = createImageBuildProgressTracker({
    ...(build.onProgress === undefined ? {} : { onProgress: build.onProgress }),
    ...(build.stallTimeoutMs === undefined ? {} : { stallTimeoutMs: build.stallTimeoutMs }),
  });

  try {
    await commandRunner("docker", buildArgs, {
      cwd: spec.contextDirectory,
      onOutput: progress.write,
      ...(build.stallTimeoutMs === undefined ? {} : { idleTimeoutMs: build.stallTimeoutMs }),
      ...(build.signal === undefined ? {} : { signal: build.signal }),
    });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === COMMAND_IDLE_TIMEOUT_CODE
    ) {
      const last = progress.current();
      throw createBuildkitCompilerError(
        IMAGE_BUILD_STALLED_CODE,
        `The workspace image build stopped making progress ${describeImageBuildStep(last)}: it wrote nothing for ${formatDuration(build.stallTimeoutMs ?? 0)}${
          last === undefined ? "" : ` after its last output at ${last.progressAt}`
        }, and was stopped. A package mirror or registry that stopped answering does this; build again when it answers.`,
      );
    }
    // A shell-less custom base dies on the very first RUN with runc's exec error; translate it
    // into the contract's own words instead of surfacing a container-runtime stack line.
    if (
      plan.osFamily === "custom" &&
      error instanceof Error &&
      /\/bin\/sh.*(no such file|not found)|(no such file|not found).*\/bin\/sh/is.test(
        error.message,
      )
    ) {
      throw createBuildkitCompilerError(
        "custom-base-missing-shell",
        `The custom base image '${plan.baseImage}' has no /bin/sh — the custom base contract requires a POSIX shell.`,
      );
    }
    throw error;
  }

  if (imageTarPath === undefined) {
    return;
  }

  await commandRunner("docker", ["save", "--output", imageTarPath, spec.imageReference], {
    cwd: spec.contextDirectory,
  });
};

/**
 * The Docker-free planning half of a compile: blueprint → OS family → resolved plan → rendered
 * Containerfile → content hash.
 *
 * `planHash` hashes the platform and the rendered Containerfile — the exact build input — so two
 * plans with the same hash produce byte-identical build instructions for one platform (and, modulo upstream base image/package
 * drift that Docker layer caching is equally blind to, identical image content). The worker uses
 * this to skip the BuildKit walk + publish entirely when the hash matches an already-published
 * image.
 */
export interface PlannedWorkspaceImageBuild {
  readonly osFamily: BuildkitTargetOsFamily;
  /** What the image is built for: every build of the plan passes it to the builder. */
  readonly platform: WorkspaceImagePlatform;
  readonly imagePlan: ResolvedImagePlan;
  readonly containerfile: string;
  readonly planHash: string;
  /** Files an extension's lines copy in, written into the build context beside the Containerfile. */
  readonly contextFiles?: readonly ContainerfileContextFile[];
}

export interface ContainerfileContextFile {
  readonly name: string;
  readonly content: Uint8Array;
}

/**
 * What a runtime's builder adds to the rendered Containerfile, just before its `ENTRYPOINT` (the
 * host VM's guest Docker engine), and the files those lines copy in. Its lines are part of the
 * Containerfile and so of the plan hash; a line naming each file's digest makes the hash follow
 * the files too.
 */
export interface ContainerfileExtension {
  readonly lines: readonly string[];
  readonly files: readonly ContainerfileContextFile[];
}

/** The runtime's extension for a plan of this OS family and blueprint, or none. May throw. */
export type ContainerfileExtender = (
  osFamily: BuildkitTargetOsFamily,
  blueprint: WorkspaceBlueprint,
) => ContainerfileExtension | undefined;

const FINAL_ENTRYPOINT = /^ENTRYPOINT \[.*\]\s*$/m;

export const planWorkspaceImageBuild = (input: {
  readonly blueprint: WorkspaceBlueprint;
  readonly platform: WorkspaceImagePlatform;
  readonly options?: Pick<BuildkitCompilerOptions, "autoOsFamilyOrder">;
  readonly extend?: ContainerfileExtender;
  /** The images sealant's binaries are copied from; the pins when unset. */
  readonly images?: BakedImages;
}): PlannedWorkspaceImageBuild => {
  const parsed = parseBuildkitOsBuilderCompileInput({
    blueprint: parseWorkspaceBlueprint(input.blueprint),
  });
  const osFamily = selectBuildkitOsFamily({
    blueprint: parsed.blueprint,
    ...(input.options?.autoOsFamilyOrder === undefined
      ? {}
      : { autoOsFamilyOrder: input.options.autoOsFamilyOrder }),
  });
  const imagePlan = mapBlueprintToResolvedImagePlan(parsed.blueprint, osFamily, input.platform);
  const rendered = renderContainerfile(
    imagePlan,
    input.platform,
    input.images ?? defaultBakedImages,
  );
  const extension = input.extend?.(osFamily, parsed.blueprint);
  if (extension !== undefined && !FINAL_ENTRYPOINT.test(rendered)) {
    throw new Error("The planned Containerfile has no ENTRYPOINT line to extend before.");
  }
  const containerfile =
    extension === undefined
      ? rendered
      : rendered.replace(FINAL_ENTRYPOINT, (line) => [...extension.lines, line].join("\n"));

  return {
    osFamily,
    platform: input.platform,
    imagePlan,
    containerfile,
    ...(extension === undefined || extension.files.length === 0
      ? {}
      : { contextFiles: extension.files }),
    // The platform as well: most families render one Containerfile for both, and an image built
    // for one must never be reused for the other.
    planHash: createHash("sha256")
      .update(`${input.platform}\n`, "utf8")
      .update(containerfile, "utf8")
      .digest("hex"),
  };
};

export const compileWorkspaceBuildSpec = async (input: {
  readonly blueprint: WorkspaceBlueprint;
  readonly platform: WorkspaceImagePlatform;
  readonly options?: BuildkitCompilerOptions;
  readonly extend?: ContainerfileExtender;
  /** The images sealant's binaries are copied from; the pins when unset. */
  readonly images?: BakedImages;
}): Promise<BuildkitOsBuilderCompileResult> => {
  const planned = planWorkspaceImageBuild(input);
  const { osFamily, imagePlan, platform } = planned;
  const buildContext = await writeBuildContext(
    imagePlan,
    planned.containerfile,
    platform,
    planned.contextFiles ?? [],
  );
  const commandRunner = input.options?.commandRunner ?? runBuildkitCommand;
  const emitTarball = input.options?.emitTarball ?? true;

  let imageProbe: Awaited<ReturnType<typeof readImageProbe>>;
  try {
    await buildImageTarball(
      buildContext.spec,
      emitTarball ? buildContext.imageTarPath : undefined,
      commandRunner,
      imagePlan,
      platform,
      {
        ...(input.options?.onProgress === undefined
          ? {}
          : { onProgress: input.options.onProgress }),
        ...(input.options?.stallTimeoutMs === undefined
          ? {}
          : { stallTimeoutMs: input.options.stallTimeoutMs }),
        ...(input.options?.cacheDirectory === undefined
          ? {}
          : { cacheDirectory: input.options.cacheDirectory }),
        ...(input.options?.signal === undefined ? {} : { signal: input.options.signal }),
        planHash: planned.planHash,
      },
    );
    imageProbe = await readImageProbe(
      buildContext.spec.imageReference,
      commandRunner,
      buildPlatformOf(planned),
    );
  } catch (error) {
    // A failed build leaves nothing worth keeping; the caller never sees the context path.
    await removeBuildContext(buildContext.contextDirectory);
    throw error;
  }

  return parseBuildkitOsBuilderCompileResult({
    builder: {
      id: osFamily,
      osFamily,
    },
    artifacts: [
      emitTarball
        ? {
            kind: "oci-image",
            name: defaultImageNameForBlueprint(imagePlan.blueprint, osFamily),
            path: buildContext.imageTarPath,
            reference: buildContext.spec.imageReference,
            loader: "docker-load",
          }
        : {
            kind: "oci-image",
            name: defaultImageNameForBlueprint(imagePlan.blueprint, osFamily),
            reference: buildContext.spec.imageReference,
            loader: "docker-engine",
          },
      {
        kind: "metadata",
        name: `${defaultImageNameForBlueprint(imagePlan.blueprint, osFamily)}-image-plan`,
        path: buildContext.imagePlanPath,
        format: "json",
      },
      {
        kind: "metadata",
        name: `${defaultImageNameForBlueprint(imagePlan.blueprint, osFamily)}-buildkit-spec`,
        path: buildContext.buildSpecPath,
        format: "json",
      },
    ],
    metadata: {
      defaultArtifactName: defaultImageNameForBlueprint(imagePlan.blueprint, osFamily),
      notes: [
        `Compiled by the ${osFamily} BuildKit compiler for ${platform}.`,
        ...(imageProbe.note === undefined ? [] : [imageProbe.note]),
      ],
      planHash: planned.planHash,
      ...(imageProbe.probe === undefined ? {} : { imageProbe: imageProbe.probe }),
    },
    buildkit: {
      imagePlan,
      spec: buildContext.spec,
    },
  });
};

/**
 * Reads the image probe's answer back from a built image (person-layout.ts). One short container
 * with no network that only prints the file; an image whose answer cannot be read or parsed is
 * recorded without one, which a reader treats as unknown, and the build stands.
 */
const readImageProbe = async (
  imageReference: string,
  commandRunner: BuildkitCommandRunner,
  platform: WorkspaceImagePlatform | undefined,
): Promise<{
  readonly probe?: WorkspaceImageProbe;
  readonly note?: string;
}> => {
  try {
    const { stdout } = await commandRunner("docker", [
      "run",
      "--rm",
      "--pull=never",
      "--network=none",
      ...platformArgs(platform),
      "--entrypoint",
      "/bin/sh",
      imageReference,
      "-c",
      `cat ${IMAGE_PROBE_PATH}`,
    ]);
    return { probe: parseWorkspaceImageProbe(JSON.parse(stdout)) };
  } catch (error) {
    const reason = error instanceof Error ? (error.message.split("\n")[0] ?? "") : String(error);
    return {
      note: `The image probe could not be read back from the image: ${reason}`,
    };
  }
};

const platformArgs = (platform: WorkspaceImagePlatform | undefined): string[] =>
  platform === undefined ? [] : ["--platform", platform];

/** `10 min`, `90 s`. */
const formatDuration = (ms: number): string =>
  ms >= 60_000 && ms % 60_000 === 0
    ? `${String(ms / 60_000)} min`
    : `${String(Math.round(ms / 1000))} s`;

/**
 * Reads the image probe back from an image already in the local Docker Engine (`readImageProbe`),
 * for an image this compiler built earlier: the answer it recorded then is the image's answer now.
 */
export const readWorkspaceImageProbe = (
  imageReference: string,
  platform: WorkspaceImagePlatform | undefined,
  commandRunner: BuildkitCommandRunner = runBuildkitCommand,
) => readImageProbe(imageReference, commandRunner, platform);

/** The local image name a compile of this plan builds and tags (`<name>:latest`). */
export const localImageNameOf = (plan: ResolvedImagePlan): string =>
  defaultImageNameForBlueprint(plan.blueprint, plan.osFamily);

/** Public helper used by callers/tests that only need planning (without running Docker). */
export const mapBlueprintToBuildkitImagePlan = (
  blueprint: WorkspaceBlueprint,
  osFamily: BuildkitTargetOsFamily,
  platform: WorkspaceImagePlatform,
) => {
  return mapBlueprintToResolvedImagePlan(blueprint, osFamily, platform);
};

/** Shared installation bodies and static boot entries for the native Ubuntu/Nix materializer. */
export const nativeWorkspaceInstallation = (
  blueprint: WorkspaceBlueprint,
): {
  readonly family: "ubuntu" | "nix";
  readonly shell: string;
  readonly bootEntries: ReadonlyArray<readonly [string, string]>;
} => {
  const support = boatSupport(blueprint);
  if (!support.supported) throw createBuildkitCompilerError(support.detail, support.message);
  const parsed = parseWorkspaceBlueprint(blueprint);
  for (const source of parsed.sources.inputs) {
    if (source.purpose !== "dotfiles" || source.kind !== "git") continue;
    const url = new URL(source.url);
    if (
      url.password !== "" ||
      (url.username !== "" && url.protocol !== "ssh:") ||
      url.search !== "" ||
      url.hash !== ""
    ) {
      throw createBuildkitCompilerError(
        "native-dotfiles-unsafe-url",
        "Native dotfiles URLs must omit credentials, query parameters and fragments.",
      );
    }
  }
  const candidates: readonly ("ubuntu" | "nix")[] =
    parsed.target.os.family === "nix"
      ? ["nix"]
      : parsed.target.os.family === "ubuntu"
        ? ["ubuntu"]
        : ["ubuntu", "nix"];
  const { family, plan } = (() => {
    let unsupported: unknown;
    for (const candidateFamily of candidates) {
      try {
        return {
          family: candidateFamily,
          plan: mapBlueprintToResolvedImagePlan(parsed, candidateFamily, "linux/amd64"),
        };
      } catch (error) {
        if (!(error instanceof UnsupportedWorkspacePackageError)) throw error;
        unsupported = error;
      }
    }
    throw unsupported;
  })();
  if (plan.dotfiles?.applyAt === "build" && plan.dotfiles.authSecretId !== undefined) {
    throw createBuildkitCompilerError(
      "native-dotfiles-tmpfs-unproven",
      "Authenticated build dotfiles require proven tmpfs file staging.",
    );
  }
  const extras = catalogExtras(plan);
  const chezmoi = chezmoiInstallCommands(plan);
  const dotfiles = dotfilesInstallCommand(plan);
  const shell = [
    ...(family === "ubuntu"
      ? [
          [
            // Boat's NodeSource nodejs bundles npm and conflicts with Ubuntu's separate npm package.
            "if dpkg-query -W -f='${Version}' nodejs 2>/dev/null | grep -q nodesource; then",
            "command -v npm && npm --version",
            ...ubuntuPackageCommands(plan, "provided"),
            "else",
            ...ubuntuPackageCommands(plan),
            "fi",
          ].join("\n"),
        ]
      : [nixPackageCommands(plan).join("\n")]),
    ...extras.releases.map((release) => releaseInstallCommands(release).join("\n")),
    ...(extras.npmGlobal.length === 0
      ? []
      : [
          `npm install -g --prefix /usr/local --force ${extras.npmGlobal.map(shellQuote).join(" ")}`,
        ]),
    ...extras.postInstall,
    ...(chezmoi === undefined ? [] : [chezmoi.join("\n")]),
    ...harnessInstallCommands(plan, "native"),
    personLayoutCommands({
      family,
      dockerService: parsed.tooling.services?.docker?.enabled === true,
    }).join(";\n"),
    `usermod -s ${shellQuote(distroDefinitions[family].shellPaths[plan.customization.defaultShell])} root`,
    ...(dotfiles === undefined ? [] : [dotfiles]),
    ...imageProbeCommands({ require: true }),
  ]
    .map((command) => `(\n${command}\n)`)
    .join("\n");
  return { family, shell, bootEntries: staticBootEntries(plan) };
};
