/**
 * Shared boot helper for the Docker-backed sealantd e2e specs (extracted from the P3 `proof.e2e.ts`
 * flow). Boots the baked workspace image so its real entrypoint launches `sealantd` on a control
 * socket, then exposes the container id + socket path for a transport to bridge into.
 *
 * Kept out of the default unit run: only the `*.e2e.ts` specs (run via `test:e2e`) import it, and
 * they require Docker + the prebuilt image.
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** Image produced by the P3-Build phase (Fedora + sealantd baked in). */
export const DEFAULT_IMAGE_REF = "sealant-workspace-fedora:latest";
/** Control socket path `sealantd boot` listens on (matches SEALANT_CONTROL_SOCKET in the builder). */
export const DEFAULT_CONTROL_SOCKET = "/run/sealant/control.sock";
/** Resolved `workingDirectory` default; `sealantd boot` checks `<this>/.git` to decide whether to clone. */
export const DEFAULT_WORKING_DIRECTORY = "/workspace/repo";

/** Run `docker <args>`, resolving with trimmed stdout or rejecting with stderr. */
export const docker = (args: readonly string[]): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn("docker", [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) {
        resolve(stdout.trim());
      } else {
        reject(new Error(`docker ${args.join(" ")} exited ${code ?? "?"}: ${stderr.trim()}`));
      }
    });
  });

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Returns true when the baked image is present locally (used to skip e2e specs gracefully). Tries
 * `docker image inspect` first, then falls back to a reference-filtered `docker image ls`: under the
 * containerd image store, `inspect <repo:tag>` can fail to resolve a locally-tagged image that is
 * nonetheless listed and runnable, so the listing fallback avoids skipping a present image.
 */
export const isImagePresent = async (imageRef = DEFAULT_IMAGE_REF): Promise<boolean> => {
  try {
    await docker(["image", "inspect", imageRef, "--format", "{{.Id}}"]);
    return true;
  } catch {
    // Fall through to the listing fallback below.
  }

  try {
    const listed = await docker(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", imageRef]);
    return listed.length > 0;
  } catch {
    return false;
  }
};

/**
 * Release-gating mode for the e2e specs: with `SEALANT_E2E_REQUIRE_IMAGE=1` an absent baked image
 * is a FAILURE, not a graceful skip — the release pipeline must prove the runtime contract against
 * the pinned sealantd image rather than silently skipping the suite. Call at module top level
 * right after `isImagePresent()`, with whether the spec's run sets it; the throw fails the whole
 * file loudly.
 */
export const assertImageRequirement = (imageAvailable: boolean, required: boolean): void => {
  if (!imageAvailable && required) {
    throw new Error(
      `SEALANT_E2E_REQUIRE_IMAGE=1 but ${DEFAULT_IMAGE_REF} is not present. ` +
        "Build it first: DOCKER_BUILDKIT=1 pnpm --filter @sealant/workspaces exec tsx scripts/sealantd-build-image.mts",
    );
  }
};

export interface BootedSealantd {
  /** Container id of the booted workspace. */
  readonly containerId: string;
  /** In-container control socket path sealantd is listening on. */
  readonly socketPath: string;
  /** Tears down the container and removes the host workspace mount. */
  readonly teardown: () => Promise<void>;
}

/**
 * Boots the baked image via its REAL entrypoint so `sealantd` runs in the background, then waits for
 * the control socket to appear. A host dir with a `.git/` marker is bind-mounted at the working
 * directory so the entrypoint skips its clone (no network, no real repo); the foreground is replaced
 * with `sleep infinity` to keep the container alive.
 */
export const bootSealantdContainer = async (
  options: {
    readonly imageRef?: string;
    readonly socketPath?: string;
    readonly workingDirectory?: string;
  } = {},
): Promise<BootedSealantd> => {
  const imageRef = options.imageRef ?? DEFAULT_IMAGE_REF;
  const socketPath = options.socketPath ?? DEFAULT_CONTROL_SOCKET;
  const workingDirectory = options.workingDirectory ?? DEFAULT_WORKING_DIRECTORY;

  const workspaceMount = mkdtempSync(join(tmpdir(), "sealantd-e2e-"));
  mkdirSync(join(workspaceMount, ".git"));

  const containerId = await docker([
    "run",
    "-d",
    "--rm",
    // `sealantd boot` requires repo url/ref to be present in the env contract even when the clone is
    // skipped (the `.git` bind mount below makes boot skip the actual clone). These are run-dynamic
    // vars the runtime adapter would normally inject; we supply placeholders so config validation
    // passes and the daemon boots without touching the network.
    "-e",
    "SEALANT_WORKSPACE_REPO_URL=https://example.invalid/skipped.git",
    "-e",
    "SEALANT_WORKSPACE_REPO_REF=main",
    "-e",
    "SEALANT_FOREGROUND_COMMAND=sleep infinity",
    "-v",
    `${workspaceMount}:${workingDirectory}`,
    imageRef,
  ]);

  const teardown = async (): Promise<void> => {
    await docker(["rm", "-f", containerId]).catch(() => {});
    rmSync(workspaceMount, { recursive: true, force: true });
  };

  let socketReady = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      await docker(["exec", containerId, "test", "-S", socketPath]);
      socketReady = true;
      break;
    } catch {
      await delay(100);
    }
  }

  if (!socketReady) {
    const logs = await docker(["logs", containerId]).catch(() => "(no logs)");
    await teardown();
    throw new Error(`sealantd control socket never appeared. Entrypoint logs:\n${logs}`);
  }

  return { containerId, socketPath, teardown };
};
