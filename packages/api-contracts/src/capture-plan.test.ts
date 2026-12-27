import { Schema } from "effect";
import { describe, expect, it } from "vitest";

import { planReadsRepositories, planRepositoriesSchema } from "./capture-plan.js";

const decode = Schema.decodeUnknownSync(planRepositoriesSchema);

/** A repository as sealantd's ADR-0016 names it on the wire. */
const API = {
  name: "api",
  path: "/workspace/repo/api",
  worktree_id: "wt_api",
  epoch: 2,
  head: { n: 7, capture_id: "cap_7", manifest_key: "captures/wt_api/2/7.json", manifest: {} },
  get_urls: { "captures/wt_api/2/7.json": "https://store.invalid/7" },
  existing: "materialise",
  remotes: [{ name: "origin", url: "git@github.com:acme/api.git" }],
};

describe("plan.get repositories", () => {
  it("takes a project's repository and one added to the session, with a head or without", () => {
    const { remotes: _remotes, ...bare } = API;
    const added = { ...bare, path: "/workspace/repos/api", head: null, existing: "adopt" };
    expect(decode({ repositories: [API, added] })).toEqual({ repositories: [API, added] });
  });

  it("reads an answer without repositories as it was", () => {
    expect(decode({})).toEqual({});
  });

  it.each([
    [
      "a name that is not one directory",
      { ...API, name: "../api", path: "/workspace/repo/../api" },
    ],
    ["a path that does not end in the name", { ...API, path: "/workspace/repo/other" }],
    ["a relative path", { ...API, path: "repo/api" }],
    ["no worktree id", { ...API, worktree_id: "" }],
    ["an unknown way to treat what is there", { ...API, existing: "replace" }],
    ["no head key at all", { ...API, head: undefined }],
  ])("refuses %s", (_what, repository) => {
    expect(() => decode({ repositories: [repository] })).toThrow();
  });
});

describe("planReadsRepositories", () => {
  it("answers repositories only to a daemon that lists the feature", () => {
    expect(planReadsRepositories({ manifest_features: ["symrefs", "repositories"] })).toBe(true);
    expect(planReadsRepositories({ manifest_features: ["symrefs"] })).toBe(false);
    expect(planReadsRepositories({ manifest_features: null })).toBe(false);
    expect(planReadsRepositories({})).toBe(false);
  });
});
