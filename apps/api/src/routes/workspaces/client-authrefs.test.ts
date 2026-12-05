import { describe, expect, it } from "@effect/vitest";
import {
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  type GitHubAppInstallation,
  type GitHubInstallationRepoService,
  type GitHubInstallationRepositoryCacheRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { githubInstallationRepositoryRow, githubInstallationRow } from "@sealant/db/testing/rows";
import { newWorkspaceSchema } from "@sealant/validators";
import { Effect, Layer, Result, Schema } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import { validateClientSuppliedAuthRefs } from "./client-authrefs.js";

/**
 * The worker turns `sources.*.authRef` into real capability: the GitHub namespace mints an
 * installation token with no grant check of its own, and any other value is passed to
 * `docker build --secret src=<value>` as a host file path. These tests pin the API-side gate
 * that makes both unreachable for refs the caller made up.
 */

const specWithDotfilesAuthRef = (authRef: string, url = "https://github.com/o/dots.git") =>
  Schema.decodeUnknownSync(newWorkspaceSchema)({
    sources: {
      workspace: { kind: "mount", hostPath: "/srv/store/worktrees/session-1" },
      inputs: [
        {
          id: "dotfiles-test",
          purpose: "dotfiles",
          url,
          authRef,
        },
      ],
    },
    harness: { id: "claude-code" },
  });

const installationRepositoryRecord = githubInstallationRepositoryRow({
  id: "ghrepo_1",
  installationId: "ghinst_1",
  repositoryId: "repo_1",
  owner: "o",
  name: "dots",
  fullName: "o/dots",
  defaultBranch: "main",
  removedAt: null,
});

const stubLayers = (overrides: {
  readonly record?: typeof installationRepositoryRecord | undefined;
  readonly installationStatus?: GitHubAppInstallation["status"];
  readonly hasGrant?: boolean;
}) => {
  const installations = fakeService<GitHubInstallationRepoService>({
    getInstallationById: (_id: string) =>
      Effect.succeed(
        githubInstallationRow({ id: "ghinst_1", status: overrides.installationStatus ?? "active" }),
      ),
    userHasInstallationGrant: (_input: { installationId: string; userId: string }) =>
      Effect.succeed(overrides.hasGrant ?? true),
  });
  const installationRepositories = fakeService<GitHubInstallationRepositoryCacheRepoService>({
    getInstallationRepositoryById: (_id: string) =>
      Effect.succeed("record" in overrides ? overrides.record : installationRepositoryRecord),
  });
  return Layer.mergeAll(
    Layer.succeed(GitHubInstallationRepo, installations),
    Layer.succeed(GitHubInstallationRepositoryCacheRepo, installationRepositories),
  );
};

const run = (
  spec: ReturnType<typeof specWithDotfilesAuthRef>,
  layers: Layer.Layer<GitHubInstallationRepo | GitHubInstallationRepositoryCacheRepo>,
) =>
  validateClientSuppliedAuthRefs({ ownerUserId: "user_1", spec }).pipe(
    Effect.provide(Layer.merge(layers, testApiEnv())),
    Effect.result,
  );

describe("client-supplied authRefs", () => {
  it.effect(
    "rejects a non-GitHub authRef — the value would become a host file path build secret",
    () =>
      Effect.gen(function* () {
        const result = yield* run(specWithDotfilesAuthRef("/root/.ssh/id_ed25519"), stubLayers({}));
        expect(Result.isFailure(result)).toBe(true);
        expect(String(result)).toMatch(/must reference a GitHub installation repository/);
      }),
  );

  it.effect("rejects a GitHub authRef for an installation the caller has no grant on", () =>
    Effect.gen(function* () {
      const result = yield* run(
        specWithDotfilesAuthRef("github-installation-repository:ghrepo_1"),
        stubLayers({ hasGrant: false }),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/does not have access/);
    }),
  );

  it.effect("rejects a GitHub authRef for an unknown installation repository", () =>
    Effect.gen(function* () {
      const result = yield* run(
        specWithDotfilesAuthRef("github-installation-repository:ghrepo_unknown"),
        stubLayers({ record: undefined }),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/not found/);
    }),
  );

  it.effect("rejects a GitHub authRef when the installation is suspended", () =>
    Effect.gen(function* () {
      const result = yield* run(
        specWithDotfilesAuthRef("github-installation-repository:ghrepo_1"),
        stubLayers({ installationStatus: "suspended" }),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/not active/);
    }),
  );

  it.effect("accepts a GitHub authRef the caller has a grant on (the rerun path)", () =>
    Effect.gen(function* () {
      const result = yield* run(
        specWithDotfilesAuthRef("github-installation-repository:ghrepo_1"),
        stubLayers({}),
      );
      expect(Result.isSuccess(result)).toBe(true);
    }),
  );

  it.effect.each([
    "https://evil.example/o/dots.git",
    "https://github.com.evil.example/o/dots.git",
    "https://github.com@evil.example/o/dots.git",
    "https://token@github.com/o/dots.git",
    "http://github.com/o/dots.git",
    "https://github.com:8443/o/dots.git",
    "https://github.com/o/other.git",
    "https://github.com/someone-else/dots.git",
    "https://github.com/o/dots.git/../../x/y",
    "https://github.com/o/dots/extra",
    "https://github.com/o/%64ots.git",
    "https://github.com/o/dots.git?ref=x",
    "https://github.com/o/dots.git#x",
  ])("refuses to send the installation token to %s", (url) =>
    Effect.gen(function* () {
      const result = yield* run(
        specWithDotfilesAuthRef("github-installation-repository:ghrepo_1", url),
        stubLayers({}),
      );
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/not the repository this authRef was issued for/);
    }),
  );

  it.effect("reads the repository it was issued for case-insensitively, with or without .git", () =>
    Effect.gen(function* () {
      for (const url of ["https://github.com/O/Dots", "https://GitHub.com/o/dots.git"]) {
        const result = yield* run(
          specWithDotfilesAuthRef("github-installation-repository:ghrepo_1", url),
          stubLayers({}),
        );
        expect(Result.isSuccess(result)).toBe(true);
      }
    }),
  );

  it.effect("accepts a spec with no authRefs without touching the repositories", () =>
    Effect.gen(function* () {
      const spec = Schema.decodeUnknownSync(newWorkspaceSchema)({
        sources: { workspace: { kind: "mount", hostPath: "/srv/store/worktrees/session-1" } },
        harness: { id: "claude-code" },
      });
      // Empty stubs: any repository call would throw, proving none happens.
      const layers = Layer.mergeAll(
        Layer.succeed(GitHubInstallationRepo, fakeService<GitHubInstallationRepoService>({})),
        Layer.succeed(
          GitHubInstallationRepositoryCacheRepo,
          fakeService<GitHubInstallationRepositoryCacheRepoService>({}),
        ),
      );
      const result = yield* run(spec, layers);
      expect(Result.isSuccess(result)).toBe(true);
    }),
  );

  it.effect("validates the workspace source authRef too", () =>
    Effect.gen(function* () {
      const spec = Schema.decodeUnknownSync(newWorkspaceSchema)({
        sources: {
          workspace: {
            kind: "git",
            url: "https://github.com/o/app.git",
            authRef: "/etc/passwd",
          },
        },
        harness: { id: "claude-code" },
      });
      const result = yield* run(spec, stubLayers({}));
      expect(Result.isFailure(result)).toBe(true);
      expect(String(result)).toMatch(/sources\.workspace/);
    }),
  );
});
