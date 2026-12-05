import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";

import { newWorkspaceSchema } from "@sealant/validators";
import { Schema } from "effect";
import { expect, it } from "vitest";

import { nativeWorkspaceInstallation } from "../../buildkit/buildkit-builder.js";
import { createWorkspaceBuildSpec } from "../../buildkit/docker-parity.fixture.js";
import { createNativeRecipe } from "./recipe.js";
import { NATIVE_RUNTIME_PIN } from "./runtime-bundle.js";

const run = promisify(execFile);

/**
 * Where apt reads Ubuntu 24.04 from: the image's own archive first, then a full mirror of it. A
 * mirror carries the same suites (noble, -updates, -security) and components, so what resolves
 * there is what the archive resolves: the proof is unchanged, only the host it downloads from.
 */
const UBUNTU_ARCHIVES = [
  "http://archive.ubuntu.com/ubuntu",
  "http://mirrors.edge.kernel.org/ubuntu",
] as const;
const ARCHIVE_PROBE_MS = 20_000;

/** The first archive that serves noble's release file in time, or why none did. */
const reachableArchive = async (): Promise<
  { readonly ok: true; readonly url: string } | { readonly ok: false; readonly reason: string }
> => {
  const failures: string[] = [];
  for (const url of UBUNTU_ARCHIVES) {
    try {
      const response = await fetch(`${url}/dists/noble/InRelease`, {
        method: "HEAD",
        signal: AbortSignal.timeout(ARCHIVE_PROBE_MS),
      });
      if (response.ok) return { ok: true, url };
      failures.push(`${new URL(url).host}: HTTP ${String(response.status)}`);
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      failures.push(
        `${new URL(url).host}: ${cause instanceof Error ? `${cause.name}: ${cause.message}` : String(cause)}`,
      );
    }
  }
  return { ok: false, reason: failures.join("; ") };
};

it("resolves the project's Ubuntu catalog packages inside the actual native bootstrap root", async ({
  annotate,
  skip,
}) => {
  const archive = await reachableArchive();
  if (!archive.ok) {
    // An outage of Ubuntu's archive and its mirror says nothing about the recipe: skipped, never
    // passed, and said where CI shows it.
    const note = `skipped: Ubuntu archive unreachable (${archive.reason})`;
    process.stdout.write(
      process.env["GITHUB_ACTIONS"] === "true"
        ? `::warning title=recipe.e2e::${note}\n`
        : `${note}\n`,
    );
    return skip(note);
  }
  const sources =
    archive.url === UBUNTU_ARCHIVES[0]
      ? []
      : [
          // The image's deb822 sources name the archive and the security host; both move.
          `sed -i -e 's|http://archive.ubuntu.com/ubuntu|${archive.url}|g' -e 's|http://security.ubuntu.com/ubuntu|${archive.url}|g' /etc/apt/sources.list.d/ubuntu.sources`,
        ];
  if (sources.length > 0)
    await annotate(`Ubuntu archive unreachable; resolved from ${archive.url}`);
  const base = createWorkspaceBuildSpec();
  const spec = Schema.decodeUnknownSync(newWorkspaceSchema)({
    ...base,
    target: {
      os: { family: "ubuntu", mode: "prefer" },
      runtime: { family: "boat", mode: "require" },
    },
    harness: { id: "codex" },
    customization: { ...base.customization, defaultShell: "zsh" },
    tooling: {
      packages: [
        "pnpm",
        "bun",
        "python",
        "uv",
        "mise",
        "github-cli",
        "lazygit",
        "bat",
        "curl",
        "unzip",
        "jq",
        "ripgrep",
        "fd",
        "fzf",
        "starship",
        "zsh-autosuggestions",
        "zsh-syntax-highlighting",
        "zsh-history-substring-search",
        "direnv",
        "doppler",
        "postgresql-client",
        "redis-cli",
      ].map((id) => ({ id })),
    },
  });
  const recipe = await createNativeRecipe(spec, {
    identity: { ...NATIVE_RUNTIME_PIN, platform: "linux/amd64" },
    files: () => [],
  });
  if (!recipe.ok) throw recipe.error;
  // The VM is the workspace: the project installs on the Ubuntu root itself, after the agent's
  // own packages. The same base image stands in for the VM here.
  const agentPackages = recipe.value.installScript
    .split("\n")
    .find((line) => line.startsWith("DEBIAN_FRONTEND=noninteractive apt-get install -y "));
  const apt = nativeWorkspaceInstallation(spec)
    .shell.split("\n")
    .find(
      (line) =>
        line.startsWith("DEBIAN_FRONTEND=noninteractive apt-get install -y ") &&
        line.split(/\s+/).includes("npm"),
    );
  if (agentPackages === undefined || apt === undefined)
    throw new Error("Native Ubuntu installation commands missing");
  const name = `boat-recipe-proof-${randomUUID()}`;
  try {
    const result = await run(
      "docker",
      [
        "run",
        "--name",
        name,
        "--label",
        "sealant-dev=boat-stream",
        "ubuntu:24.04",
        "/bin/bash",
        "-ceu",
        [
          ...sources,
          "apt-get update",
          agentPackages,
          apt.replace("apt-get install -y", "apt-get --simulate install"),
        ].join("\n"),
      ],
      { timeout: 240_000, maxBuffer: 8 * 1024 * 1024 },
    );
    expect(result.stdout).toContain("Inst nodejs");
    expect(result.stdout).toContain("Inst npm");
    expect(result.stdout).toContain("Inst gh");
    expect(result.stdout).toContain("Inst redis-tools");
  } finally {
    await run("docker", ["rm", "--force", name], { timeout: 30_000 });
  }
}, 310_000);
