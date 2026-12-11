#!/usr/bin/env node
// Every changeset a pull request adds or changes must be one the Version workflow can consume. The
// rule: on a scratch copy of the workspace, `changeset version` exits 0 and none of those files is
// still there afterwards. It catches both ways a changeset has failed Version on a main branch:
//
// - one the tool refuses, such as a private or ignored package beside a released one (mend#2127,
//   SLNT-1659): `changeset version` exits 1 and Version fails on every push;
// - one the tool keeps, such as one naming only private packages while `privatePackages.version` is
//   false (sealant#796, SLNT-1685): `changeset version` exits 0, bumps nothing and never deletes
//   the file, so once nothing else is pending every push to main gets an empty version commit and
//   GitHub refuses to open a pull request with no commits.
//
// A changeset meant to release nothing is the empty one `changeset --empty` writes, which the tool
// consumes. In pre mode (.changeset/pre.json) the tool keeps every changeset by design, so the rule
// cannot judge one there; sealant has no pre mode (next builds come from next-version.mjs).
//
//   node check-changesets.mjs --base <ref>   # the changesets added or changed since <ref>
//   node check-changesets.mjs                # every pending changeset
//
// Run from anywhere in the repository; it reads the working tree, untracked changesets included.
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);

/** A changeset file: a Markdown file directly in .changeset/, other than its README. */
export const isChangeset = (file) =>
  /^\.changeset\/[^/]+\.md$/.test(file) && file !== ".changeset/README.md";

/**
 * What `changeset version` reads and writes: the workspace's manifests, its CHANGELOGs and
 * .changeset/. Nothing else, so a copy costs milliseconds; the tool resolves its changelog module
 * from its own install when the copy has no node_modules.
 */
export const isReleaseInput = (file) =>
  file.startsWith(".changeset/") ||
  /(^|\/)(package\.json|CHANGELOG\.md|pnpm-workspace\.yaml)$/.test(file);

/** The tool's own message: its error lines without colour codes, prefixes or stack frames. */
export const toolMessage = (output) =>
  output
    // oxlint-disable-next-line no-control-regex -- the escape that starts a colour code
    .replaceAll(/\u001b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.replace(/^🦋\s+(?:error|warn|info)?\s*/u, "").trimEnd())
    .filter((line) => line !== "" && !/^\s*at /.test(line))
    .join("\n");

/**
 * The verdict on one run. `checked` are the changesets under test, `status` and `output` the run's
 * exit code and text, `left` the changeset files still in the copy afterwards.
 */
export const changesetProblems = ({ checked, status, output, left, preMode = false }) => {
  if (checked.length === 0) return [];
  if (preMode) {
    return [
      ".changeset/pre.json is present: in pre mode `changeset version` keeps every changeset, so this check cannot judge them.",
    ];
  }
  if (status !== 0) {
    return [
      `\`changeset version\` refuses the pending changesets (exit ${status}), so the Version workflow would fail on every push to main. Checked: ${checked.join(", ")}.\n${toolMessage(output)}`,
    ];
  }
  const kept = new Set(left);
  return checked
    .filter((file) => kept.has(file))
    .map(
      (file) =>
        `${file} is never consumed: \`changeset version\` releases nothing from it and leaves it in place, so once it is the only pending changeset every push to main fails the Version workflow. It names a package that never versions here (a private one, under privatePackages.version: false, or an ignored one). Name only published packages, or delete it.`,
    );
};

const git = (root, args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const lines = (text) => text.split("\n").filter((line) => line !== "");

/** The changesets to check: added or changed since `base`, or every pending one. */
export const changesetsToCheck = (root, base) => {
  const untracked = lines(git(root, ["ls-files", "--others", "--exclude-standard", ".changeset/"]));
  const changed =
    base === undefined
      ? lines(git(root, ["ls-files", ".changeset/"]))
      : lines(
          git(root, [
            "diff",
            "--name-only",
            "--no-renames",
            "--diff-filter=AM",
            base,
            "--",
            ".changeset/",
          ]),
        );
  return [...new Set([...changed, ...untracked])]
    .filter(isChangeset)
    .filter((file) => existsSync(path.join(root, file)))
    .toSorted();
};

/** Runs `changeset version` on a scratch copy of `root` and judges `checked`. */
export const checkChangesets = (root, checked) => {
  if (checked.length === 0) return [];
  const scratch = mkdtempSync(path.join(tmpdir(), "check-changesets-"));
  try {
    const files = lines(git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]));
    for (const file of files.filter(isReleaseInput)) {
      const from = path.join(root, file);
      if (!existsSync(from)) continue;
      mkdirSync(path.dirname(path.join(scratch, file)), { recursive: true });
      copyFileSync(from, path.join(scratch, file));
    }
    const run = spawnSync(
      process.execPath,
      [require.resolve("@changesets/cli/bin.js"), "version"],
      {
        cwd: scratch,
        encoding: "utf8",
        env: { ...process.env, CI: "true", NO_COLOR: "1", FORCE_COLOR: "0" },
      },
    );
    if (run.error !== undefined) throw run.error;
    return changesetProblems({
      checked,
      status: run.status ?? 1,
      output: `${run.stdout}${run.stderr}`,
      left: checked.filter((file) => existsSync(path.join(scratch, file))),
      preMode: existsSync(path.join(scratch, ".changeset/pre.json")),
    });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
};

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  const args = process.argv.slice(2);
  const baseAt = args.indexOf("--base");
  const base = baseAt === -1 ? undefined : args[baseAt + 1];
  if (baseAt !== -1 && base === undefined) throw new Error("--base <ref>");
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const checked = changesetsToCheck(root, base);
  if (checked.length === 0) {
    console.log(
      base === undefined ? "No pending changeset." : `No changeset added or changed since ${base}.`,
    );
    process.exit(0);
  }
  const problems = checkChangesets(root, checked);
  if (problems.length > 0) {
    // A GitHub annotation holds one line; the tool's message follows it in the log.
    for (const problem of problems) {
      const [first, ...rest] = problem.split("\n");
      console.log(`::error::${first}`);
      if (rest.length > 0) console.log(rest.join("\n"));
    }
    process.exit(1);
  }
  console.log(`changeset version consumes every changeset checked: ${checked.join(", ")}.`);
}
