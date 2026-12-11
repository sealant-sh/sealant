import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  changesetProblems,
  isChangeset,
  isReleaseInput,
  toolMessage,
} from "./check-changesets.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const script = path.join(root, "tooling/scripts/check-changesets.mjs");

const changeset = (entries) =>
  `---\n${entries.map(([name, level]) => `"${name}": ${level}`).join("\n")}\n---\n\nWhat changed.\n`;

/**
 * A repository holding sealant's own manifests, CHANGELOGs and .changeset/ at one commit, so the
 * real tool judges each changeset under the real config and the real public and private packages.
 */
const checkout = (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), "check-changesets-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const files = execFileSync("git", ["ls-files"], { cwd: root, encoding: "utf8" })
    .split("\n")
    .filter(isReleaseInput);
  for (const file of files) {
    mkdirSync(path.dirname(path.join(directory, file)), { recursive: true });
    copyFileSync(path.join(root, file), path.join(directory, file));
  }
  const git = (...args) => execFileSync("git", args, { cwd: directory, encoding: "utf8" });
  git("init", "--quiet", "--initial-branch=main");
  git("add", "--all");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "-m",
    "base",
  );
  const add = (name, text) => writeFileSync(path.join(directory, ".changeset", name), text);
  const check = (...args) =>
    spawnSync(process.execPath, [script, ...args], { cwd: directory, encoding: "utf8" });
  return { add, check, git };
};

test("a changeset naming a published package is consumed, and the check passes", (t) => {
  const { add, check } = checkout(t);
  add("sdk-fix.md", changeset([["@sealant/sdk", "patch"]]));
  const run = check("--base", "HEAD");
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /consumes every changeset checked: \.changeset\/sdk-fix\.md\./);
});

test("an empty changeset, the tool's way to release nothing, passes", (t) => {
  const { add, check } = checkout(t);
  add("nothing.md", "---\n---\n\nInternal only.\n");
  const run = check("--base", "HEAD");
  assert.equal(run.status, 0, run.stdout + run.stderr);
});

test("a changeset naming only private packages fails, naming the file (sealant#796)", (t) => {
  const { add, check } = checkout(t);
  add(
    "private-only.md",
    changeset([
      ["@sealant/validators", "patch"],
      ["@sealant/db", "patch"],
    ]),
  );
  const run = check("--base", "HEAD");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^::error::\.changeset\/private-only\.md is never consumed: `changeset version` releases nothing from it and leaves it in place/m,
  );
});

test("a changeset the tool refuses fails with the tool's own message (mend#2127)", (t) => {
  const { add, check } = checkout(t);
  add(
    "mixed.md",
    changeset([
      ["@sealant/db", "patch"],
      ["@sealant/sdk", "patch"],
    ]),
  );
  const run = check("--base", "HEAD");
  assert.equal(run.status, 1, run.stdout + run.stderr);
  assert.match(
    run.stdout,
    /^::error::`changeset version` refuses the pending changesets \(exit 1\)/m,
  );
  assert.match(run.stdout, /Checked: \.changeset\/mixed\.md\./);
  assert.match(run.stdout, /^Error: Found mixed changeset mixed$/m);
  assert.match(run.stdout, /^Found ignored packages: @sealant\/db$/m);
  // The message, not the tool's stack or colours.
  assert.doesNotMatch(run.stdout, /\u001b\[|^\s*at /m);
});

test("only what the pull request added or changed is judged", (t) => {
  const { add, check, git } = checkout(t);
  // A bad changeset already on the base is not this pull request's to answer for.
  add("old.md", changeset([["@sealant/db", "patch"]]));
  git("add", "--all");
  git(
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "--quiet",
    "-m",
    "old",
  );
  const none = check("--base", "HEAD");
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.match(none.stdout, /No changeset added or changed since HEAD\./);
  // With no base, every pending changeset is judged.
  const all = check();
  assert.equal(all.status, 1, all.stdout + all.stderr);
  assert.match(all.stdout, /\.changeset\/old\.md is never consumed/);
  // A changed one is judged again.
  add("old.md", changeset([["@sealant/workspaces", "minor"]]));
  const changed = check("--base", "HEAD");
  assert.equal(changed.status, 1, changed.stdout + changed.stderr);
  assert.match(changed.stdout, /\.changeset\/old\.md is never consumed/);
});

test("the files the check copies and judges", () => {
  assert.ok(isChangeset(".changeset/quiet-owls.md"));
  assert.ok(!isChangeset(".changeset/README.md"));
  assert.ok(!isChangeset(".changeset/config.json"));
  assert.ok(!isChangeset(".changeset/nested/x.md"));
  for (const file of [
    "package.json",
    "pnpm-workspace.yaml",
    "packages/sdk/package.json",
    "packages/sdk/CHANGELOG.md",
    ".changeset/config.json",
  ]) {
    assert.ok(isReleaseInput(file), file);
  }
  assert.ok(!isReleaseInput("packages/sdk/src/index.ts"));
});

test("pre mode is refused rather than misjudged; nothing checked is nothing to say", () => {
  const checked = [".changeset/a.md"];
  assert.deepEqual(changesetProblems({ checked: [], status: 1, output: "", left: [] }), []);
  assert.match(
    changesetProblems({ checked, status: 0, output: "", left: checked, preMode: true })[0],
    /pre mode/,
  );
  assert.deepEqual(changesetProblems({ checked, status: 0, output: "", left: [] }), []);
  assert.equal(
    toolMessage(
      "🦋  \u001b[31merror\u001b[39m Error: Found mixed changeset a\n🦋  error     at run (x.js:1:1)\n",
    ),
    "Error: Found mixed changeset a",
  );
});
