/**
 * The script that writes a person's logins into a home, run for real against temporary
 * directories, under the host's `sh` and each of dash and bash installed here, plus any shell
 * `SEALANT_TEST_SHELLS` names (busybox, for one); both halves run under it. The test's own uid and gid stand in for the home's owner, so
 * `chown` needs no root; the marker and lock live in a scratch state directory instead of
 * `/run/sealant-homes`.
 */
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "@effect/vitest";
import { CLAUDE_KEY_DIR } from "@sealant/db";
import { Effect, Exit, Stream } from "effect";

import { SealantControlError, type SealantAttachedProcess } from "../sealantd/runtime/service.js";
import {
  buildCredentialFilesWriteCommand,
  credentialFilesWriteFailure,
} from "./credential-files.js";
import {
  buildHomeCredentialScript,
  HOME_SCRIPT_EXIT,
  homeLoginsKept,
  KEPT_LOGINS_EXIT,
  homePathProblem,
  homeScriptStdin,
  homeStateKey,
  runHomeScriptInSession,
  type HomeCredentialProvider,
  type HomeCredentialScriptInput,
  type HomeScriptSession,
} from "./home-credentials.js";

const SYSTEM_PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin";
const uid = process.getuid?.() ?? 0;
const gid = process.getgid?.() ?? 0;

const roots: string[] = [];
const scratch = () => {
  const root = mkdtempSync(join(tmpdir(), "sealant-home-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** Where a command really is, on this process's PATH (`""` when it is not there). */
const commandPath = (name: string) =>
  spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" }).stdout.trim();

/** A shell the scripts run under; `dir` holds an `sh` that is it, put first on both PATHs. */
interface Shell {
  readonly name: string;
  readonly path: string;
  readonly dir?: string;
}
const hostSh = realpathSync(commandPath("sh"));
const shellDirs: string[] = [];
/**
 * dash and bash where installed, and any shell `SEALANT_TEST_SHELLS` names (`:`-separated), each
 * once. busybox only when named: some distributions build it to prefer its own applets (Ubuntu's
 * runs its own `setpriv`, not util-linux's), which no image's `sh` does; Alpine's does not.
 */
const otherShells = [
  ...["dash", "bash"].map(commandPath),
  ...(process.env["SEALANT_TEST_SHELLS"] ?? "").split(":"),
]
  .filter((path) => path.startsWith("/"))
  .map((path) => realpathSync(path));
const SHELLS: readonly Shell[] = [
  { name: `sh (${basename(hostSh)})`, path: hostSh },
  ...[...new Set(otherShells)]
    .filter((path) => path !== hostSh)
    .map((found): Shell => {
      const name = basename(found);
      const dir = mkdtempSync(join(tmpdir(), `sealant-sh-${name}-`));
      shellDirs.push(dir);
      symlinkSync(found, join(dir, "sh"));
      return { name, path: join(dir, "sh"), dir };
    }),
];
afterAll(() => {
  for (const dir of shellDirs) rmSync(dir, { recursive: true, force: true });
});
/** Whether dash (Debian's and Ubuntu's `sh`) is among them. */
const dashCovered = SHELLS.some(({ path }) => basename(realpathSync(path)) === "dash");
let shell: Shell = SHELLS[0] ?? { name: "sh", path: "sh" };

/** Runs `body` once under each shell. */
const forEachShell = (name: string, body: () => void) => {
  for (const candidate of SHELLS) {
    describe(`${name} · ${candidate.name}`, () => {
      beforeAll(() => {
        shell = candidate;
      });
      body();
    });
  }
};

/**
 * A test that cannot run here: in CI it fails, naming why, so a missing tool never passes quietly;
 * elsewhere it is skipped, with the reason in its name.
 */
const unavailable = (name: string, why: string) =>
  process.env["CI"] === undefined
    ? it.skip(`${name} (skipped: ${why})`, () => {})
    : it(name, () => {
        throw new Error(`${name} cannot run on this runner: ${why}.`);
      });

describe("the shells the scripts run under", () => {
  it("include the host's sh", () => {
    expect(SHELLS[0]?.path).toBe(hostSh);
  });
  if (!dashCovered) {
    unavailable("include dash", "dash is not installed, so the scripts did not run under it");
  }
});

type Writes = readonly { readonly provider: HomeCredentialProvider; readonly content: string }[];
type RunInput = Omit<HomeCredentialScriptInput, "writes" | "stateDir" | "token" | "claudeKeys"> & {
  readonly writes: Writes;
  readonly keys?: readonly { readonly id: string; readonly content: string }[];
  readonly keptKeys?: readonly { readonly id: string; readonly content: string }[];
  readonly removedKeys?: readonly string[];
  /** Defaults to the next token of this world: every exec issued later than the last. */
  readonly token?: string;
};

/**
 * One scratch world: homes under `root`, markers and locks under `state`. `pathPrefix` goes first
 * on both halves' PATH (the exec's, and the owner's half's fixed one), for commands that record
 * how they were run.
 */
const world = (
  options: { readonly pathPrefix?: string; readonly env?: Readonly<Record<string, string>> } = {},
) => {
  const root = scratch();
  const prefix = [options.pathPrefix, shell.dir]
    .flatMap((entry) => (entry === undefined ? [] : [`${entry}:`]))
    .join("");
  const env = {
    ...process.env,
    // Not a top-level shell: a bash built to source the system and user bashrc when sshd seems to
    // have started it (stdin a socket, as Node's spawnSync input is, and SHLVL below 1) would
    // otherwise run this machine's shell setup first, which can put its own PATH before ours.
    SHLVL: "1",
    ...options.env,
    PATH: `${prefix}${process.env["PATH"] ?? SYSTEM_PATH}`,
  };
  const state = join(root, "state");
  // A home the script makes is seeded from the skeleton. This machine's /etc/skel is not the test's:
  // GitHub's runner images keep 816 MB of toolchains there, and a cold copy of it took 23–38 s
  // (sealant#370). A test seeds from this empty one unless it passes its own.
  const emptySkel = join(root, "skel-empty");
  mkdirSync(emptySkel, { mode: 0o755 });
  let issued = 0;
  const nextToken = () => {
    issued += 1;
    return String(issued);
  };
  const scriptOf = (input: RunInput) =>
    buildHomeCredentialScript({
      ...input,
      token: input.token ?? nextToken(),
      skel: input.skel ?? emptySkel,
      stateDir: state,
      parentOwnerUid: input.parentOwnerUid ?? uid,
      // Images keep node on the fixed system PATH; this machine's may be elsewhere.
      ownerPath: `${prefix}${SYSTEM_PATH}:${dirname(process.execPath)}`,
      writes: input.writes.map(({ provider }) => provider),
      claudeKeys: {
        writes: (input.keys ?? []).map(({ id }) => id),
        restores: (input.keptKeys ?? []).map(({ id }) => id),
        removes: input.removedKeys ?? [],
      },
    });
  const run = (input: RunInput) =>
    spawnSync(shell.path, ["-c", scriptOf(input)], {
      input: homeScriptStdin(
        [...input.writes, ...(input.keys ?? []), ...(input.keptKeys ?? [])].map(
          ({ content }) => content,
        ),
      ),
      encoding: "utf8",
      env,
    });
  const markerPath = (home: string) => join(state, `${homeStateKey(home)}.generation`);
  const marker = (home: string) =>
    existsSync(markerPath(home)) ? readFileSync(markerPath(home), "utf8") : undefined;
  const home = (name: string) => {
    const path = join(root, name);
    mkdirSync(path, { mode: 0o700 });
    return path;
  };
  return { root, state, skel: emptySkel, env, scriptOf, run, marker, markerPath, home, nextToken };
};

const GEN_A = "generation-alice-1";
const GEN_B = "generation-bob-01";

const mode = (path: string) => lstatSync(path).mode & 0o7777;
const read = (path: string) => readFileSync(path, "utf8");

describe("homePathProblem", () => {
  it("takes an absolute, normalised path outside /workspace", () => {
    expect(homePathProblem("/home/m4fkq2x7a")).toBeUndefined();
    expect(homePathProblem("/run/mend/conv/ses_1")).toBeUndefined();
    expect(homePathProblem("/root")).toBeUndefined();
  });

  it("refuses relative, unnormalised, odd and /workspace paths", () => {
    for (const home of [
      "home/x",
      "/",
      "/home/x/",
      "/home//x",
      "/home/./x",
      "/home/../etc",
      "/home/x y",
      "/home/$HOME",
      "/workspace",
      "/workspace/harness-home/people/acc_1",
    ]) {
      expect(homePathProblem(home), home).toBeDefined();
    }
  });
});

forEachShell("buildHomeCredentialScript", () => {
  it("fences a delayed put when cleanup finds the home missing", () => {
    const w = world();
    const home = join(w.root, "not-created-yet");
    const removed = w.run({
      home,
      token: "2",
      fence: { kind: "release", generation: GEN_A },
      writes: [],
      removes: [],
    });
    expect(removed.status).toBe(HOME_SCRIPT_EXIT.missing);
    const late = w.run({
      home,
      token: "1",
      fence: { kind: "take", generation: GEN_A },
      createWithOwner: { uid, gid },
      writes: [{ provider: "claude", content: "fake-late-login" }],
      removes: [],
    });
    expect(late.status).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(existsSync(join(home, ".claude/.credentials.json"))).toBe(false);
  });

  it("writes each login 0600, owned by the home's owner, and keeps the marker outside the home", () => {
    const w = world();
    const home = w.home("alice");
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [
        { provider: "claude", content: '{"claudeAiOauth":{"accessToken":"at-alice"}}' },
        { provider: "github", content: 'github.com:\n    oauth_token: "gho_alice"\n' },
      ],
      removes: [],
    });
    expect(result.status, result.stderr).toBe(0);
    const claude = join(home, ".claude/.credentials.json");
    expect(read(claude)).toBe('{"claudeAiOauth":{"accessToken":"at-alice"}}');
    expect(mode(claude)).toBe(0o600);
    expect(lstatSync(claude).uid).toBe(uid);
    expect(mode(join(home, ".claude"))).toBe(0o700);
    expect(read(join(home, ".config/gh/hosts.yml"))).toContain("gho_alice");
    expect(w.marker(home)).toBe(GEN_A);
    expect(mode(w.state)).toBe(0o700);
  });

  it("decides a write whose stdin arrives late only once it has it, under the lock: a late write from an earlier hold lands nowhere", async () => {
    const w = world();
    const home = w.home("conv");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "alice-v1" }],
        removes: [],
      }).status,
    ).toBe(0);

    // Alice's refresh push starts, and its stdin is held back (a stalled exec).
    const late = spawn(
      shell.path,
      [
        "-c",
        w.scriptOf({
          home,
          fence: { kind: "held", generation: GEN_A },
          writes: [{ provider: "claude", content: "alice-v2" }],
          removes: [],
        }),
      ],
      { stdio: ["pipe", "ignore", "pipe"], env: w.env },
    );
    const exited = new Promise<number | null>((resolve) => late.on("exit", resolve));
    await new Promise((resolve) => setTimeout(resolve, 200));

    // Meanwhile the hand-over: the home is released and Bob takes it.
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "claude", content: "bob-v1" }],
        removes: [],
      }).status,
    ).toBe(0);

    // Alice's push finally gets its stdin.
    late.stdin.end(homeScriptStdin(["alice-v2"]));
    expect(await exited).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("bob-v1");
    expect(w.marker(home)).toBe(GEN_B);
  });

  it("refuses every exec issued before a later one ran: two late execs cannot cross people", () => {
    const w = world();
    const home = w.home("conv");
    // An orphan marker of Alice's (an unconfirmed take landed after its own cleanup).
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "alice-v1" }],
        removes: [],
      }).status,
    ).toBe(0);
    // Issued now, both stall: Alice's retried take, and Mend's release of the unrecorded home.
    const lateTake = { token: w.nextToken() };
    const lateRelease = { token: w.nextToken() };
    // The release Mend retried runs, and Bob takes the home.
    expect(
      w.run({ home, fence: { kind: "release-unfenced" }, writes: [], removes: [] }).status,
    ).toBe(0);
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "claude", content: "bob-v1" }],
        removes: [],
      }).status,
    ).toBe(0);
    // Now the two stalled execs run, release first.
    expect(
      w.run({ home, fence: { kind: "release-unfenced" }, writes: [], removes: [], ...lateRelease })
        .status,
    ).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "alice-v2" }],
        removes: [],
        ...lateTake,
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("bob-v1");
    expect(w.marker(home)).toBe(GEN_B);
  });

  it("refuses every token while the mark is not a number", () => {
    const w = world();
    const home = w.home("hal");
    mkdirSync(w.state, { recursive: true });
    writeFileSync(join(w.state, `${homeStateKey(home)}.hw`), "");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "x" }],
        removes: [],
        token: "999",
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("refuses a home in a parent its owner could rename it in", () => {
    const w = world();
    const parent = join(w.root, "shared");
    mkdirSync(parent, { mode: 0o775 });
    spawnSync("chmod", ["0775", parent]);
    const home = join(parent, "ivy");
    mkdirSync(home, { mode: 0o700 });
    const take = (parentOwnerUid?: number) =>
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "x" }],
        removes: [],
        ...(parentOwnerUid === undefined ? {} : { parentOwnerUid }),
      }).status;
    // Group-writable without the sticky bit.
    expect(take()).toBe(HOME_SCRIPT_EXIT.untrusted);
    // Belonging to someone else.
    spawnSync("chmod", ["0755", parent]);
    expect(take(uid + 1)).toBe(HOME_SCRIPT_EXIT.untrusted);
    expect(existsSync(join(home, ".claude"))).toBe(false);
    expect(take()).toBe(0);
  });

  it("counts a take its own hold already made as done, even after later writes", () => {
    const w = world();
    const home = w.home("jo");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "launch" }],
        removes: [],
        token: "0",
      }).status,
    ).toBe(0);
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "claude", content: "refreshed" }],
        removes: [],
      }).status,
    ).toBe(0);
    // The launch delivered again: nothing is rewritten, nothing fails.
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "claude", content: "launch" }],
        removes: [],
        token: "0",
      }).status,
    ).toBe(0);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("refreshed");
  });

  it("fences takes, writes and releases by the marker", () => {
    const w = world();
    const home = w.home("conv");
    const take = (generation: string, content: string) =>
      w.run({
        home,
        fence: { kind: "take", generation },
        writes: [{ provider: "claude", content }],
        removes: [],
      }).status;
    expect(take(GEN_B, "bob")).toBe(0);
    // Another hold's take, write and release are refused, and change nothing.
    expect(take(GEN_A, "alice")).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "claude", content: "alice" }],
        removes: [],
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(HOME_SCRIPT_EXIT.fenced);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("bob");
    // The same hold's take again (a launch delivered twice) is accepted.
    expect(take(GEN_B, "bob-again")).toBe(0);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("bob-again");
    // Bob's release removes everything; an unfenced release removes whatever is there.
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_B }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(existsSync(join(home, ".claude/.credentials.json"))).toBe(false);
    expect(w.marker(home)).toBeUndefined();
    expect(take(GEN_A, "alice")).toBe(0);
    expect(
      w.run({ home, fence: { kind: "release-unfenced" }, writes: [], removes: [] }).status,
    ).toBe(0);
    expect(w.marker(home)).toBeUndefined();
  });

  it("waits for the home's lock, and gives up after its wait", () => {
    const w = world();
    const home = w.home("dan");
    mkdirSync(w.state, { recursive: true });
    const holder = spawn("flock", [join(w.state, `${homeStateKey(home)}.lock`), "sleep", "3"]);
    const started = Date.now();
    while (Date.now() - started < 300) {
      // Let the holder take the lock.
    }
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "claude", content: "x" }],
      removes: [],
      lockWaitSeconds: 1,
    });
    holder.kill();
    expect(result.status).toBe(HOME_SCRIPT_EXIT.busy);
    expect(existsSync(join(home, ".claude"))).toBe(false);
  });

  it("replaces a link at the file's name instead of writing through it", () => {
    const w = world();
    const home = w.home("bob");
    mkdirSync(join(home, ".codex"));
    const elsewhere = join(w.root, "elsewhere.json");
    writeFileSync(elsewhere, "untouched");
    symlinkSync(elsewhere, join(home, ".codex/auth.json"));
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "codex", content: '{"tokens":{}}' }],
      removes: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(read(elsewhere)).toBe("untouched");
    expect(lstatSync(join(home, ".codex/auth.json")).isSymbolicLink()).toBe(false);
  });

  it.skipIf(uid === 0)(
    "follows a login directory linked inside the home (dotfiles), refuses one linked outside it, in writes and releases",
    () => {
      const w = world();
      const home = w.home("erin");
      mkdirSync(join(home, "dotfiles/claude"), { recursive: true });
      symlinkSync(join(home, "dotfiles/claude"), join(home, ".claude"));
      expect(
        w.run({
          home,
          fence: { kind: "take", generation: GEN_A },
          writes: [{ provider: "claude", content: "erin" }],
          removes: [],
        }).status,
      ).toBe(0);
      expect(read(join(home, "dotfiles/claude/.credentials.json"))).toBe("erin");
      expect(lstatSync(join(home, ".claude")).isSymbolicLink()).toBe(true);

      const other = join(w.root, "someone-else");
      mkdirSync(other);
      writeFileSync(join(other, "auth.json"), "theirs");
      symlinkSync(other, join(home, ".codex"));
      expect(
        w.run({
          home,
          fence: { kind: "held", generation: GEN_A },
          writes: [{ provider: "codex", content: "x" }],
          removes: [],
        }).status,
      ).toBe(HOME_SCRIPT_EXIT.linkOnTheWay);
      expect(
        w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
          .status,
      ).toBe(HOME_SCRIPT_EXIT.linkOnTheWay);
      expect(read(join(other, "auth.json"))).toBe("theirs");
    },
  );

  it("refuses a home reached through a symbolic link, writing nothing", () => {
    const w = world();
    mkdirSync(join(w.root, "real"));
    symlinkSync(join(w.root, "real"), join(w.root, "linked"));
    const result = w.run({
      home: join(w.root, "linked"),
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "claude", content: "{}" }],
      removes: [],
    });
    expect(result.status).toBe(HOME_SCRIPT_EXIT.linkOnTheWay);
    expect(existsSync(join(w.root, "real/.claude"))).toBe(false);
  });

  it("refuses a home that does not exist, unless told whose to make", () => {
    const w = world();
    const home = join(w.root, "missing/frank");
    const take = (createWithOwner?: { uid: number; gid: number }) =>
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        ...(createWithOwner === undefined ? {} : { createWithOwner }),
        writes: [{ provider: "claude", content: "{}" }],
        removes: [],
      });
    expect(take().status).toBe(HOME_SCRIPT_EXIT.missing);
    const made = take({ uid, gid });
    expect(made.status, made.stderr).toBe(0);
    expect(mode(home)).toBe(0o700);
    expect(lstatSync(home).uid).toBe(uid);
    // A parent it had to make stays reachable.
    expect(mode(join(home, ".."))).toBe(0o755);
    // Seeded from the test's empty skeleton, not this machine's /etc/skel.
    expect(readdirSync(home)).toEqual([".claude"]);
  });

  it("seeds a home it makes from the skeleton, and keeps the home 0700", () => {
    const w = world();
    const skel = join(w.root, "skel");
    mkdirSync(skel, { mode: 0o755 });
    writeFileSync(join(skel, ".profile"), "# skel");
    const home = join(w.root, "gina");
    const made = w.run({
      home,
      skel,
      fence: { kind: "take", generation: GEN_A },
      createWithOwner: { uid, gid },
      writes: [{ provider: "claude", content: "{}" }],
      removes: [],
    });
    expect(made.status, made.stderr).toBe(0);
    expect(read(join(home, ".profile"))).toBe("# skel");
    expect(mode(home)).toBe(0o700);
  });

  it("never puts a payload in the script itself", () => {
    const script = buildHomeCredentialScript({
      home: "/home/m1",
      fence: { kind: "take", generation: GEN_A },
      token: "1",
      writes: ["claude"],
      removes: [],
    });
    expect(script).not.toContain("secret-access-token");
    expect(homeScriptStdin(["secret-access-token"])).toBe(
      `${Buffer.from("secret-access-token").toString("base64")}\n`,
    );
  });

  it("gives the owner's half the system directories and a nix image's profile as its PATH", () => {
    const script = buildHomeCredentialScript({
      home: "/home/m1",
      fence: { kind: "take", generation: GEN_A },
      token: "1",
      writes: ["claude"],
      removes: [],
    });
    expect(script).toContain(
      "env -i PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/nix/var/nix/profiles/default/bin setpriv",
    );
  });

  it("refuses to build a script for a path that is not a home", () => {
    expect(() =>
      buildHomeCredentialScript({
        home: "/workspace/repo",
        fence: { kind: "release-unfenced" },
        token: "1",
        writes: [],
        removes: [],
      }),
    ).toThrow(/never under \/workspace/);
  });
});

/** Whether a container can be run here: the root-only race needs a real root and a real person. */
const dockerAvailable = spawnSync("docker", ["info"], { stdio: "ignore" }).status === 0;

describe.skipIf(!dockerAvailable)(
  "buildHomeCredentialScript as root, against its own home's owner",
  () => {
    it(
      "never writes outside the home while the person swaps links in it",
      { timeout: 240_000 },
      () => {
        const dir = scratch();
        const home = "/home/bob";
        const script = (fence: HomeCredentialScriptInput["fence"], token: string) =>
          buildHomeCredentialScript({
            home,
            fence,
            token,
            writes: ["claude", "codex"],
            removes: [],
            stateDir: "/run/sealant-homes",
          });
        writeFileSync(join(dir, "take.sh"), script({ kind: "take", generation: GEN_B }, "1"));
        writeFileSync(join(dir, "write.sh"), script({ kind: "held", generation: GEN_B }, "2"));
        writeFileSync(join(dir, "payload"), homeScriptStdin(["bob-claude", "bob-codex"]));
        writeFileSync(
          join(dir, "srv.sh"),
          buildHomeCredentialScript({
            home: "/srv/x",
            fence: { kind: "take", generation: GEN_A },
            token: "1",
            writes: ["claude", "codex"],
            removes: [],
            stateDir: "/run/sealant-homes",
          }),
        );
        writeFileSync(
          join(dir, "cy.sh"),
          buildHomeCredentialScript({
            home: "/home/cy",
            fence: { kind: "take", generation: GEN_A },
            token: "1",
            writes: ["claude", "codex"],
            removes: [],
            stateDir: "/run/sealant-homes",
          }),
        );
        // Root's files the person must never reach through root's writes, chmods or chowns.
        const driver = [
          "set -u",
          "useradd -m -u 1234 bob",
          "printf root-data > /victim; chmod 644 /victim; mkdir /rootdir",
          // Tokens in the exec's environment, where the person could read them through /proc.
          "export GITHUB_TOKEN=owner-github CLAUDE_CODE_OAUTH_TOKEN=owner-oauth SEALANT_SECRET=owner-secret",
          "touch /tmp/seen; chown bob /tmp/seen",
          "sh /t/take.sh < /t/payload",
          // The person swaps a link to /victim in at the file's name, and a link to /rootdir in at a
          // login directory, as fast as they can.
          `env -i PATH=/usr/bin:/bin setpriv --reuid=1234 --regid=1234 --clear-groups sh -c 'cd ${home}/.claude; while :; do ln -sf /victim .l; mv -fT .l .credentials.json 2>/dev/null; rm -f .credentials.json; done' >/dev/null 2>&1 & s1=$!`,
          `env -i PATH=/usr/bin:/bin setpriv --reuid=1234 --regid=1234 --clear-groups sh -c 'cd ${home}; while :; do ln -sfn /rootdir .x; mv -fT .x .codex 2>/dev/null; rm -f .codex; mkdir .codex 2>/dev/null; done' >/dev/null 2>&1 & s2=$!`,
          `env -i PATH=/usr/bin:/bin setpriv --reuid=1234 --regid=1234 --clear-groups sh -c 'while :; do for e in /proc/[0-9]*/environ; do tr "\\0" "\\n" < "$e" 2>/dev/null | grep "^[A-Z_]*=owner-" >> /tmp/seen; done; done' >/dev/null 2>&1 & s3=$!`,
          "i=0; while [ $i -lt 300 ]; do sh /t/write.sh < /t/payload >/dev/null 2>&1 || true; i=$((i+1)); done",
          'kill "$s1" "$s2" "$s3"; wait "$s1" "$s2" "$s3" 2>/dev/null || true',
          'echo "seen=$(sort -u /tmp/seen | tr "\n" ",")"',
          // A home root owns, other than /root, is not written into.
          "mkdir -p /srv/x; sh /t/srv.sh < /t/payload; echo \"srv=$? $(ls -A /srv/x | tr '\\n' ',')\"",
          // An executor that cannot drop to the owner: unusable, and no marker left behind.
          'useradd -m -u 1235 cy; setpriv --bounding-set=-setuid,-setgid sh /t/cy.sh < /t/payload; echo "cy=$? marker=$(ls /run/sealant-homes | grep -c generation || true)"',
          'echo "victim=$(cat /victim) owner=$(stat -c %U:%a /victim)"',
          'echo "rootdir=$(ls -A /rootdir | tr "\\n" ",")"',
        ].join("\n");
        writeFileSync(join(dir, "driver.sh"), driver);
        const result = spawnSync(
          "docker",
          ["run", "--rm", "-v", `${dir}:/t:ro`, "debian:bookworm-slim", "sh", "/t/driver.sh"],
          { encoding: "utf8", timeout: 200_000 },
        );
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("victim=root-data owner=root:644");
        expect(result.stdout).toContain("rootdir=\n");
        // The owner's half never carries the exec's tokens.
        expect(result.stdout).toContain("seen=\n");
        expect(result.stdout).toContain(`srv=${HOME_SCRIPT_EXIT.untrusted} \n`);
        // Bob's marker only (from his take): cy's take left none.
        expect(result.stdout).toContain(`cy=${HOME_SCRIPT_EXIT.cannotDrop} marker=1`);
      },
    );
  },
);
forEachShell("buildCredentialFileWriteScript for a launch's credentialsHome", () => {
  it("merges a launch and refresh into each auth.json without replacing other providers", () => {
    const w = world();
    const files = [
      [".pi/agent/auth.json", "openai-codex"],
      [".local/share/opencode/auth.json", "openai"],
    ] as const;
    for (const [relative] of files) {
      const path = join(w.root, relative);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({ other: { type: "api", key: "unrelated" } }));
    }
    for (const access of ["initial", "renewed"]) {
      const entry = {
        type: "oauth",
        refresh: "sealant-copy-cannot-refresh",
        access,
        expires: 1_900_000_000_000,
        accountId: "acct",
      };
      const { script, stdin } = buildCredentialFilesWriteCommand(
        files.map(([relative, key]) => file(`$HOME/${relative}`, JSON.stringify({ [key]: entry }))),
      );
      const result = spawnSync(shell.path, ["-c", script], {
        input: stdin,
        encoding: "utf8",
        env: { ...w.env, HOME: w.root },
      });
      expect(result.status, result.stderr).toBe(0);
      for (const [relative, key] of files) {
        expect(JSON.parse(read(join(w.root, relative)))).toEqual({
          other: { type: "api", key: "unrelated" },
          [key]: entry,
        });
        expect(mode(join(w.root, relative))).toBe(0o600);
      }
    }
  });

  it("makes the home for its owner and writes every login in one exec, taking the home", async () => {
    const { buildCredentialFileWriteScript } = await import("./credential-files.js");
    const w = world();
    const home = join(w.root, "erin");
    const claude = '{"claudeAiOauth":{"accessToken":"at-erin"}}';
    const hostsYml = 'github.com:\n    oauth_token: "gho_erin"\n';
    const stdin = homeScriptStdin([claude, hostsYml]);
    const script = buildCredentialFileWriteScript(
      {
        path: home,
        contentBase64: stdin,
        mode: "600",
        home: { uid, gid, generation: GEN_A, providers: ["claude", "github"] },
      },
      { stateDir: w.state, parentOwnerUid: uid, skel: w.skel },
    );
    // The adapters pipe `contentBase64` as it is; a launch delivered again writes again.
    const deliveries = [1, 2].map(() =>
      spawnSync(shell.path, ["-c", script], { input: stdin, encoding: "utf8", env: w.env }),
    );
    for (const result of deliveries) expect(result.status, result.stderr).toBe(0);
    expect(mode(home)).toBe(0o700);
    expect(read(join(home, ".claude/.credentials.json"))).toBe(claude);
    expect(read(join(home, ".config/gh/hosts.yml"))).toBe(hostsYml);
    expect(mode(join(home, ".claude/.credentials.json"))).toBe(0o600);
    expect(w.marker(home)).toBe(GEN_A);
    // Seeded from the test's empty skeleton, not this machine's /etc/skel.
    expect(readdirSync(home).toSorted()).toEqual([".claude", ".config"]);
  });

  it("refuses a home that is not one", async () => {
    const { buildCredentialFileWriteScript } = await import("./credential-files.js");
    expect(() =>
      buildCredentialFileWriteScript({
        path: "/workspace/harness-home",
        contentBase64: "eA==",
        mode: "600",
        home: { uid: 40001, gid: 40000, generation: GEN_A, providers: ["claude"] },
      }),
    ).toThrow(/never under \/workspace/);
  });
});

/** An attached process that has ended with `exitCode`, having written nothing. */
const attached = (exitCode: number): SealantAttachedProcess => ({
  processId: "proc_1",
  output: Stream.empty,
  exit: Effect.succeed({ exitCode }),
});

/** A plain credential file injection (no home) of `content`. */
const file = (path: string, content: string, fileMode = "600") => ({
  path,
  contentBase64: Buffer.from(content, "utf8").toString("base64"),
  mode: fileMode,
});

forEachShell("buildCredentialFilesWriteCommand, a launch's files in one command", () => {
  /** Runs the command as sealantd does: one process, stdout and stderr on one channel. */
  const runCommand = (
    w: ReturnType<typeof world>,
    command: { readonly script: string; readonly stdin: string },
  ) => {
    const result = spawnSync(shell.path, ["-c", `exec 2>&1\n${command.script}`], {
      input: command.stdin,
      encoding: "utf8",
      env: w.env,
    });
    return { exitCode: result.status ?? undefined, output: result.stdout };
  };

  it("writes plain files and a credentialsHome in one command, their content only on stdin", () => {
    const w = world();
    const claude = '{"claudeAiOauth":{"accessToken":"at-erin"}}';
    const hostsYml = 'github.com:\n    oauth_token: "gho_erin"\n';
    const files = [
      file(`${w.root}/plain/.codex/auth.json`, '{"tokens":{"access_token":"at-codex"}}'),
      {
        path: join(w.root, "erin"),
        contentBase64: homeScriptStdin([claude, hostsYml]),
        mode: "600",
        home: { uid, gid, generation: GEN_A, providers: ["claude", "github"] as const },
      },
      file(`${w.root}/plain/.gemini/token`, "ya29.token", "640"),
    ];
    const command = buildCredentialFilesWriteCommand(files, {
      stateDir: w.state,
      parentOwnerUid: uid,
      skel: w.skel,
    });
    for (const needle of ["at-erin", "gho_erin", "at-codex", "ya29.token"]) {
      expect(command.script, needle).not.toContain(needle);
    }
    for (const { contentBase64 } of files) {
      expect(command.script).not.toContain(contentBase64.split("\n")[0]);
    }

    const run = runCommand(w, command);
    expect(run.exitCode, run.output).toBe(0);
    expect(credentialFilesWriteFailure(files, run)).toBeUndefined();
    expect(read(`${w.root}/plain/.codex/auth.json`)).toBe('{"tokens":{"access_token":"at-codex"}}');
    expect(read(join(w.root, "erin/.claude/.credentials.json"))).toBe(claude);
    expect(read(join(w.root, "erin/.config/gh/hosts.yml"))).toBe(hostsYml);
    expect(w.marker(join(w.root, "erin"))).toBe(GEN_A);
    expect(read(`${w.root}/plain/.gemini/token`)).toBe("ya29.token");
    expect(mode(`${w.root}/plain/.gemini/token`)).toBe(0o640);
  });

  const traceTest =
    "under strace, no execve carries a file's content, and nothing is opened in the exec's TMPDIR";
  if (
    spawnSync("strace", ["-f", "-qq", "-e", "trace=execve", "-o", "/dev/null", "true"], {
      stdio: "ignore",
    }).status !== 0
  ) {
    unavailable(traceTest, "strace is not installed, or ptrace is refused");
  } else {
    it.skipIf(uid === 0)(traceTest, { timeout: 30_000 }, () => {
      const w = world();
      // Where the workspace's environment could point TMPDIR (saved state, for one).
      const workspaceTmp = join(w.root, "workspace-tmp");
      mkdirSync(workspaceTmp);
      // Larger than a pipe, as a here-document bash would write to a file in $TMPDIR.
      const codex = `{"tokens":{"access_token":"SECRET-codex-0002","pad":"${"x".repeat(100_000)}"}}`;
      const claude = '{"claudeAiOauth":{"accessToken":"SECRET-claude-0001"}}';
      const files = [
        file(`${w.root}/plain/.codex/auth.json`, codex),
        {
          path: join(w.root, "erin"),
          contentBase64: homeScriptStdin([claude]),
          mode: "600",
          home: { uid, gid, generation: GEN_A, providers: ["claude"] as const },
        },
      ];
      const command = buildCredentialFilesWriteCommand(files, {
        stateDir: w.state,
        parentOwnerUid: uid,
        skel: w.skel,
      });
      const trace = join(w.root, "trace");
      const run = spawnSync(
        "strace",
        [
          "-f",
          "-qq",
          "-v",
          "-s",
          "1000000",
          "-e",
          "trace=execve,open,openat,creat",
          "-o",
          trace,
          shell.path,
          "-c",
          command.script,
        ],
        {
          input: command.stdin,
          encoding: "utf8",
          env: { ...w.env, TMPDIR: workspaceTmp },
          maxBuffer: 16 * 1024 * 1024,
        },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(read(`${w.root}/plain/.codex/auth.json`)).toBe(codex);
      expect(read(join(w.root, "erin/.claude/.credentials.json"))).toBe(claude);
      const lines = read(trace).split("\n");
      const execs = lines.filter((line) => line.includes("execve(")).join("\n");
      for (const needle of [
        "SECRET-codex-0002",
        "SECRET-claude-0001",
        ...files.map(({ contentBase64 }) => contentBase64.slice(0, 24)),
      ]) {
        expect(execs, needle).not.toContain(needle);
      }
      const opens = lines.filter((line) => /\b(open|openat|creat)\(/.test(line)).join("\n");
      expect(opens).not.toContain(workspaceTmp);
    });
  }

  it("stops at the first file refused, naming it with its own error and exit code", () => {
    const w = world();
    // `.codex` is a regular file, so the second file's directory cannot be made.
    writeFileSync(`${w.root}/.codex`, "");
    const files = [
      file(`${w.root}/.claude/.credentials.json`, "a"),
      file(`${w.root}/.codex/auth.json`, "b"),
      file(`${w.root}/.gemini/token`, "c"),
    ];

    const run = runCommand(w, buildCredentialFilesWriteCommand(files));
    expect(run.exitCode).not.toBe(0);
    const failure = credentialFilesWriteFailure(files, run) ?? "";
    const named = `Writing credential file '${w.root}/.codex/auth.json' exited with ${run.exitCode}: `;
    expect(failure.startsWith(named), failure).toBe(true);
    expect(failure.slice(named.length)).toContain(`${w.root}/.codex`);
    expect(read(`${w.root}/.claude/.credentials.json`)).toBe("a");
    expect(existsSync(`${w.root}/.gemini`)).toBe(false);
  });

  it("writes nothing when its stdin ends before every file's content, and names the file", () => {
    const w = world();
    const files = [file(`${w.root}/a/auth.json`, "a"), file(`${w.root}/b/auth.json`, "b")];
    const command = buildCredentialFilesWriteCommand(files);

    const run = runCommand(w, { ...command, stdin: command.stdin.split("\n")[0] ?? "" });
    expect(run.exitCode).toBe(HOME_SCRIPT_EXIT.shortPayload);
    expect(credentialFilesWriteFailure(files, run)).toBe(
      `Writing credential file '${w.root}/b/auth.json' exited with ${HOME_SCRIPT_EXIT.shortPayload}.`,
    );
    expect(existsSync(`${w.root}/a`)).toBe(false);
  });
});

forEachShell("pi's and opencode's ChatGPT logins", () => {
  const COPY = "sealant-copy-cannot-refresh";
  const entry = (access: string) =>
    JSON.stringify({ type: "oauth", access, refresh: COPY, expires: 1, accountId: "acc_1" });
  const json = (path: string): Record<string, unknown> => JSON.parse(read(path));

  it("merges the entry into each tool's auth.json, keeping every other login, 0600", () => {
    const w = world();
    const home = w.home("alice");
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    writeFileSync(
      join(home, ".pi/agent/auth.json"),
      JSON.stringify({ anthropic: { type: "api", key: "sk-own" } }),
    );
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [
        { provider: "pi", content: entry("at-pi") },
        { provider: "opencode", content: entry("at-oc") },
      ],
      removes: [],
    });
    expect(result.status, result.stderr).toBe(0);
    const pi = join(home, ".pi/agent/auth.json");
    expect(json(pi)).toEqual({
      anthropic: { type: "api", key: "sk-own" },
      "openai-codex": JSON.parse(entry("at-pi")),
    });
    expect(mode(pi)).toBe(0o600);
    const opencode = join(home, ".local/share/opencode/auth.json");
    expect(json(opencode)).toEqual({ openai: JSON.parse(entry("at-oc")) });
    expect(lstatSync(opencode).uid).toBe(uid);
  });

  it("never replaces or removes a login the person made inside the tool (decision 8a)", () => {
    const w = world();
    const home = w.home("alice");
    mkdirSync(join(home, ".local/share/opencode"), { recursive: true });
    const own = { type: "oauth", access: "own", refresh: "own-refresh", expires: 2 };
    writeFileSync(join(home, ".local/share/opencode/auth.json"), JSON.stringify({ openai: own }));
    const put = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [
        { provider: "pi", content: entry("at-pi") },
        { provider: "opencode", content: entry("at-copy") },
      ],
      removes: [],
    });
    expect(put.status).toBe(KEPT_LOGINS_EXIT.encode(["opencode"]));
    expect(homeLoginsKept(put.status ?? undefined)).toEqual(["opencode"]);
    expect(json(join(home, ".pi/agent/auth.json"))).toEqual({
      "openai-codex": JSON.parse(entry("at-pi")),
    });
    expect(json(join(home, ".local/share/opencode/auth.json"))).toEqual({ openai: own });
    // A release removes only sealant's copies: the person's own login stays.
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(json(join(home, ".local/share/opencode/auth.json"))).toEqual({ openai: own });
  });

  it("removes only the copy on a null or a release, keeping the file and its other entries", () => {
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [
          { provider: "pi", content: entry("at-pi") },
          { provider: "opencode", content: entry("at-oc") },
        ],
        removes: [],
      }).status,
    ).toBe(0);
    const pi = join(home, ".pi/agent/auth.json");
    const withOther = { ...json(pi), google: { type: "api", key: "own" } };
    writeFileSync(pi, JSON.stringify(withOther));
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [],
        removes: ["pi"],
      }).status,
    ).toBe(0);
    expect(json(pi)).toEqual({ google: { type: "api", key: "own" } });
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(json(join(home, ".local/share/opencode/auth.json"))).toEqual({});
  });

  it("writes through Mend's links to where the file really is, inside the home", () => {
    const w = world();
    const home = w.home("alice");
    // Mend's person layout: the data directory lives in the saved directory, and its auth.json
    // is a link back into the home, whose target does not exist yet.
    const saved = join(w.root, "saved/.local/share/opencode");
    mkdirSync(saved, { recursive: true });
    mkdirSync(join(home, ".local/share"), { recursive: true });
    symlinkSync(saved, join(home, ".local/share/opencode"));
    mkdirSync(join(home, ".mend/opencode"), { recursive: true, mode: 0o700 });
    symlinkSync(join(home, ".mend/opencode/auth.json"), join(saved, "auth.json"));
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "opencode", content: entry("at-oc") }],
      removes: [],
    });
    expect(result.status, result.stderr).toBe(0);
    expect(json(join(home, ".mend/opencode/auth.json"))).toEqual({
      openai: JSON.parse(entry("at-oc")),
    });
    // The link in the saved directory is still a link: no login in saved state.
    expect(lstatSync(join(saved, "auth.json")).isSymbolicLink()).toBe(true);
  });

  it("refuses a login whose file really is outside the home, writing nothing", () => {
    const w = world();
    const home = w.home("alice");
    const saved = join(w.root, "saved/.local/share/opencode");
    mkdirSync(saved, { recursive: true });
    mkdirSync(join(home, ".local/share"), { recursive: true });
    symlinkSync(saved, join(home, ".local/share/opencode"));
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "opencode", content: entry("at-oc") }],
      removes: [],
    });
    expect(result.status).toBe(HOME_SCRIPT_EXIT.opencodeLoginOutside);
    expect(existsSync(join(saved, "auth.json"))).toBe(false);
  });

  it("refuses a login file with another hard link, which could be saved state", () => {
    const w = world();
    const home = w.home("alice");
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    const elsewhere = join(w.root, "saved-auth.json");
    writeFileSync(elsewhere, "{}");
    linkSync(elsewhere, join(home, ".pi/agent/auth.json"));
    const result = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "pi", content: entry("at-pi") }],
      removes: [],
    });
    expect(result.status).toBe(HOME_SCRIPT_EXIT.piLoginOutside);
    expect(read(elsewhere)).toBe("{}");
  });

  it("answers a directory at auth.json as unusable, never as a link, and a release clears the take", () => {
    const w = world();
    const home = w.home("alice");
    mkdirSync(join(home, ".pi/agent/auth.json"), { recursive: true });
    const put = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "pi", content: entry("at-pi") }],
      removes: [],
    });
    expect(put.status).toBe(HOME_SCRIPT_EXIT.piLoginUnusable);
    // The take's own release (what the API runs next) finds nothing of sealant's there and clears
    // the marker, so the next take is not answered as another person's hold.
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(w.marker(home)).toBeUndefined();
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "claude", content: "c" }],
        removes: [],
      }).status,
    ).toBe(0);
  });

  it("fails closed without node: a release or a take that would leave a pi or opencode copy is refused", () => {
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "pi", content: entry("at-pi") }],
        removes: [],
      }).status,
    ).toBe(0);
    const pi = join(home, ".pi/agent/auth.json");
    const noNode = { nodeCommand: "sealant-no-such-node" };
    // A put naming pi needs node.
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "pi", content: entry("at-pi-2") }],
        removes: [],
        ...noNode,
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.noNode);
    // A release would leave Alice's copy for the next holder: refused, the home stays held.
    expect(
      w.run({
        home,
        fence: { kind: "release", generation: GEN_A },
        writes: [],
        removes: [],
        ...noNode,
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.noNode);
    expect(json(pi)).toEqual({ "openai-codex": JSON.parse(entry("at-pi")) });
    expect(w.marker(home)).toBe(GEN_A);
    // With node, the release removes the copy.
    expect(
      w.run({ home, fence: { kind: "release", generation: GEN_A }, writes: [], removes: [] })
        .status,
    ).toBe(0);
    expect(json(pi)).toEqual({});

    // A first take that removes what it does not write is refused too when such a file exists,
    // before it makes its marker.
    const other = w.home("bob");
    mkdirSync(join(other, ".local/share/opencode"), { recursive: true });
    writeFileSync(join(other, ".local/share/opencode/auth.json"), "{}");
    expect(
      w.run({
        home: other,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "claude", content: "c" }],
        removes: ["pi", "opencode"],
        ...noNode,
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.noNode);
    expect(w.marker(other)).toBeUndefined();
    // Where there is no such file, nothing needs node.
    const empty = w.home("carol");
    expect(
      w.run({
        home: empty,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "claude", content: "c" }],
        removes: ["pi", "opencode"],
        ...noNode,
      }).status,
    ).toBe(0);
  });

  it("leaves a file that is not a JSON object as it is", () => {
    const w = world();
    const home = w.home("alice");
    mkdirSync(join(home, ".pi/agent"), { recursive: true });
    writeFileSync(join(home, ".pi/agent/auth.json"), "not json");
    const put = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [{ provider: "pi", content: entry("at-pi") }],
      removes: [],
    });
    expect(homeLoginsKept(put.status ?? undefined)).toEqual(["pi"]);
    expect(read(join(home, ".pi/agent/auth.json"))).toBe("not json");
  });

  it("carries no single quote in the merge program, which the script quotes", () => {
    const script = buildHomeCredentialScript({
      home: "/home/m4lice000",
      fence: { kind: "take", generation: GEN_A },
      token: "1",
      writes: ["pi"],
      removes: [],
    });
    expect(script).toContain("openai-codex");
    expect(script).toContain(`exit ${String(HOME_SCRIPT_EXIT.noNode)}`);
  });
});

/** Where a command really is: the shell under test for `sh`, else on this process's PATH. */
const realPath = (name: string) =>
  name === "node" ? process.execPath : name === "sh" ? shell.path : commandPath(name);

forEachShell("a login is never in any process's argv or environment", () => {
  const COPY = "sealant-copy-cannot-refresh";
  const entry = (access: string) =>
    JSON.stringify({ type: "oauth", access, refresh: COPY, expires: 1, accountId: "acc_1" });
  /** One login per provider, each carrying a secret no command line or environment may hold. */
  const LOGINS: Writes = [
    { provider: "claude", content: '{"claudeAiOauth":{"accessToken":"SECRET-claude-0001"}}' },
    { provider: "codex", content: '{"tokens":{"access_token":"SECRET-codex-0002"}}' },
    { provider: "github", content: 'github.com:\n    oauth_token: "SECRET-github-0003"\n' },
    { provider: "pi", content: entry("SECRET-pi-0004") },
    { provider: "opencode", content: entry("SECRET-opencode-0005") },
  ];
  const KEYS = [{ id: "cpl_key_secret", content: "sk-ant-api03-SECRET-key-0006" }];
  /** What must never appear: each secret, and the start of each payload's base64 line. */
  const NEEDLES = [...LOGINS, ...KEYS].flatMap(({ content }) => [
    /SECRET-[a-z]+-\d{4}/.exec(content)?.[0] ?? content,
    Buffer.from(content, "utf8").toString("base64").slice(0, 24),
  ]);

  /** A take, a write under the hold and a release, every login in each; all succeed. */
  const putAndRelease = (w: ReturnType<typeof world>) => {
    const home = w.home("alice");
    const runs = [
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: LOGINS,
        keys: KEYS,
        removes: [],
      }),
      w.run({ home, fence: { kind: "held", generation: GEN_A }, writes: LOGINS, removes: [] }),
    ];
    for (const run of runs) expect(run.status, run.stderr).toBe(0);
    // Each login really was delivered.
    expect(read(join(home, ".claude/.credentials.json"))).toContain("SECRET-claude-0001");
    expect(read(join(home, ".codex/auth.json"))).toContain("SECRET-codex-0002");
    expect(read(join(home, ".config/gh/hosts.yml"))).toContain("SECRET-github-0003");
    expect(read(join(home, ".pi/agent/auth.json"))).toContain("SECRET-pi-0004");
    expect(read(join(home, ".local/share/opencode/auth.json"))).toContain("SECRET-opencode-0005");
    expect(read(join(home, CLAUDE_KEY_DIR, "cpl_key_secret"))).toContain("SECRET-key-0006");
    const released = w.run({
      home,
      fence: { kind: "release", generation: GEN_A },
      writes: [],
      removes: [],
    });
    expect(released.status, released.stderr).toBe(0);
    return [...runs, released];
  };

  /** Runs a put and a release under shims that record every command's argv and environment. */
  const recordEveryCommand = (env?: Readonly<Record<string, string>>) => {
    const shims = scratch();
    const log = join(shims, "exec.log");
    const tr = realPath("tr");
    // Every external command the script may start: each is a shim that records its argv and
    // the environment it was started with (its own /proc/<pid>/environ), then runs the real one.
    const commands = [
      "env",
      "setpriv",
      "sh",
      "flock",
      "mkdir",
      "chmod",
      "chown",
      "base64",
      "node",
      "stat",
      "cp",
      "rm",
      "mv",
      "cat",
      "id",
      "dirname",
      "readlink",
      "ln",
      "true",
    ];
    for (const name of commands) {
      const real = realPath(name);
      if (!real.startsWith("/")) continue;
      const shim = join(shims, name);
      writeFileSync(
        shim,
        [
          "#!/bin/sh",
          `{ printf 'exec %s\\n' "$0"; printf 'arg %s\\n' "$@"; ${tr} '\\0' '\\n' < /proc/$$/environ | while IFS= read -r v; do printf 'env %s\\n' "$v"; done; } >> '${log}'`,
          `exec '${real}' "$@"`,
        ].join("\n"),
      );
      chmodSync(shim, 0o755);
    }
    putAndRelease(world({ pathPrefix: shims, ...(env === undefined ? {} : { env }) }));
    const recorded = read(log);
    const started = new Set(
      recorded
        .split("\n")
        .filter((line) => line.startsWith("exec "))
        .map((line) => line.slice(`exec ${shims}/`.length)),
    );
    return { recorded, started };
  };

  it.skipIf(uid === 0)(
    "records the argv and environment of every command the script runs, and finds no login in any",
    () => {
      const { recorded, started } = recordEveryCommand();
      // The commands that once carried a login (env's argv, setpriv's and sh's environment, node's
      // environment) and the ones that write them were all recorded.
      for (const name of ["env", "setpriv", "sh", "base64", "node", "stat", "mv"]) {
        expect(started, name).toContain(name);
      }
      for (const needle of NEEDLES) {
        expect(recorded, needle).not.toContain(needle);
      }
    },
  );

  it.skipIf(uid === 0)(
    "finds no login in any command's environment when the exec inherits exported variables of the payloads' names",
    () => {
      const inherited = Object.fromEntries(
        Array.from({ length: LOGINS.length + KEYS.length }, (_, index) => [
          `p${index}`,
          "inherited",
        ]),
      );
      const { recorded } = recordEveryCommand(inherited);
      expect(recorded).toContain("env p0=inherited");
      for (const needle of NEEDLES) {
        expect(recorded, needle).not.toContain(needle);
      }
    },
  );

  const straceWorks =
    spawnSync("strace", ["-f", "-qq", "-e", "trace=execve", "-o", "/dev/null", "true"], {
      stdio: "ignore",
    }).status === 0;

  const straceTest =
    "under strace, no execve of the whole put carries a login, and no here-document lands in the exec's TMPDIR";
  if (!straceWorks) {
    unavailable(straceTest, "strace is not installed, or ptrace is refused");
  } else {
    // Every exec stops for strace: about 7 s on the self-hosted CI VMs, where 5 s timed out.
    it.skipIf(uid === 0)(straceTest, { timeout: 30_000 }, () => {
      const w = world();
      const home = w.home("bob");
      const trace = join(w.root, "trace");
      // Where the workspace's environment could point TMPDIR (saved state, for one).
      const workspaceTmp = join(w.root, "workspace-tmp");
      mkdirSync(workspaceTmp);
      // Larger than a pipe: bash writes such a here-document to a temporary file in $TMPDIR.
      const large: Writes = LOGINS.map((login) =>
        login.provider === "codex"
          ? {
              provider: "codex",
              content: `{"tokens":{"access_token":"SECRET-codex-0002","pad":"${"x".repeat(100_000)}"}}`,
            }
          : login,
      );
      const traced = (input: RunInput) =>
        spawnSync(
          "strace",
          [
            "-f",
            "-qq",
            "-v",
            "-s",
            "1000000",
            "-e",
            "trace=execve,open,openat,creat",
            "-o",
            trace,
            shell.path,
            "-c",
          ].concat(w.scriptOf(input)),
          {
            input: homeScriptStdin(input.writes.map(({ content }) => content)),
            encoding: "utf8",
            env: { ...w.env, TMPDIR: workspaceTmp },
            maxBuffer: 16 * 1024 * 1024,
          },
        );
      const runs = [
        traced({ home, fence: { kind: "take", generation: GEN_A }, writes: LOGINS, removes: [] }),
        traced({ home, fence: { kind: "held", generation: GEN_A }, writes: large, removes: [] }),
      ];
      const traces: string[] = [];
      for (const run of runs) {
        expect(run.status, run.stderr).toBe(0);
        traces.push(read(trace));
      }
      expect(read(join(home, ".pi/agent/auth.json"))).toContain("SECRET-pi-0004");
      expect(read(join(home, ".codex/auth.json"))).toContain("x".repeat(100_000));
      const all = traces.join("\n");
      expect(all).toMatch(/execve\("[^"]*setpriv"/);
      expect(all).toMatch(/execve\("[^"]*node"/);
      const execs = all
        .split("\n")
        .filter((line) => line.includes("execve("))
        .join("\n");
      for (const needle of [
        ...NEEDLES,
        Buffer.from(large[1]?.content ?? "", "utf8")
          .toString("base64")
          .slice(0, 24),
      ]) {
        expect(execs, needle).not.toContain(needle);
      }
      // A here-document's temporary file (bash's `sh-thd`), if the shell makes one, is root's in
      // the state directory or the person's in their home, never in the exec's TMPDIR.
      const opens = all
        .split("\n")
        .filter((line) => /\b(open|openat|creat)\(/.test(line))
        .join("\n");
      expect(opens).not.toContain(workspaceTmp);
      for (const [path] of opens.matchAll(/"[^"]*sh-thd[^"]*"/g)) {
        expect(path.startsWith(`"${w.state}/`) || path.startsWith(`"${home}/`), path).toBe(true);
      }
    });
  }

  it.live("hands the script to the exec as its only argument and every payload to its stdin", () =>
    Effect.gen(function* () {
      const execs: Parameters<HomeScriptSession["execAttached"]>[0][] = [];
      const written: string[] = [];
      const session: HomeScriptSession = {
        execAttached: (options) =>
          Effect.sync(() => {
            execs.push(options);
            return attached(0);
          }),
        writeStdin: (_processId, data) =>
          Effect.sync(() => {
            written.push(Buffer.from(data).toString("utf8"));
          }),
        closeStdin: () => Effect.void,
      };
      const script = buildHomeCredentialScript({
        home: "/home/m1",
        fence: { kind: "take", generation: GEN_A },
        token: "1",
        writes: LOGINS.map(({ provider }) => provider),
        removes: [],
      });
      const stdin = homeScriptStdin(LOGINS.map(({ content }) => content));
      const exit = yield* runHomeScriptInSession(session, script, stdin);
      expect(exit.exitCode).toBe(0);
      // A plain process (no session): sealantd neither records nor publishes its stdin.
      expect(execs).toEqual([{ executable: "sh", args: ["-c", script], stdin: true }]);
      for (const needle of NEEDLES) {
        expect(JSON.stringify(execs), needle).not.toContain(needle);
      }
      expect(written.join("")).toBe(stdin);
    }),
  );

  for (const [name, refuses] of [
    ["the write", "write"],
    ["the close", "close"],
  ] as const) {
    it.live(
      `answers with the script's exit code when the daemon refuses ${name} for a process that already exited`,
      () =>
        Effect.gen(function* () {
          // VM 131 runs 8 to 10: the launch failed as `closeStdin`, daemon code 9 (process not found),
          // and the script's own exit code never reached the caller.
          const gone = new SealantControlError({
            operation: refuses === "write" ? "writeStdin" : "closeStdin",
            code: 9,
            message: "process not found: proc_1",
          });
          const session: HomeScriptSession = {
            execAttached: () => Effect.succeed(attached(HOME_SCRIPT_EXIT.missing)),
            writeStdin: () => (refuses === "write" ? Effect.fail(gone) : Effect.void),
            closeStdin: () => (refuses === "close" ? Effect.fail(gone) : Effect.void),
          };
          const exit = yield* runHomeScriptInSession(session, "exit 74", "payload");
          expect(exit.exitCode).toBe(HOME_SCRIPT_EXIT.missing);
        }),
    );
  }

  it.live(
    "fails on any other refusal of the write, and does not wait for an exit that may never come",
    () =>
      Effect.gen(function* () {
        // The script is still alive and waiting on stdin: closing it would hand it an empty payload,
        // and waiting for its exit would hang the launch.
        const refused = new SealantControlError({
          operation: "writeStdin",
          code: 16,
          message: "queue full",
        });
        let closed = false;
        const session: HomeScriptSession = {
          execAttached: () =>
            Effect.succeed({ processId: "proc_1", output: Stream.never, exit: Effect.never }),
          writeStdin: () => Effect.fail(refused),
          closeStdin: () =>
            Effect.sync(() => {
              closed = true;
            }),
        };
        const exit = yield* Effect.exit(runHomeScriptInSession(session, "cat", "payload"));
        expect(Exit.isFailure(exit)).toBe(true);
        expect(closed).toBe(false);
      }),
  );
});

const keyFile = (home: string, id: string) => join(home, CLAUDE_KEY_DIR, id);

forEachShell("Claude keys, each a file of its own", () => {
  const KEY_A = "sk-ant-api03-FAKE-key-a";
  const KEY_B = "sk-ant-api03-FAKE-key-b";

  it("writes a key 0600, owned by the home's owner, beside the subscription, and later writes leave it", () => {
    const w = world();
    const home = w.home("alice");
    const taken = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [],
      keys: [{ id: "cpl_key_a", content: KEY_A }],
      removes: [],
    });
    expect(taken.status, taken.stderr).toBe(0);
    expect(read(keyFile(home, "cpl_key_a"))).toBe(KEY_A);
    expect(mode(keyFile(home, "cpl_key_a"))).toBe(0o600);
    expect(lstatSync(keyFile(home, "cpl_key_a")).uid).toBe(uid);
    expect(mode(join(home, CLAUDE_KEY_DIR))).toBe(0o700);
    expect(mode(join(home, ".sealant"))).toBe(0o700);
    expect(existsSync(join(home, ".claude/.credentials.json"))).toBe(false);
    const subscription = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [{ provider: "claude", content: "subscription" }],
      removes: [],
    });
    expect(subscription.status, subscription.stderr).toBe(0);
    const second = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [],
      keys: [{ id: "cpl_key_b", content: KEY_B }],
      removes: [],
    });
    expect(second.status, second.stderr).toBe(0);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("subscription");
    expect(read(keyFile(home, "cpl_key_a"))).toBe(KEY_A);
    expect(read(keyFile(home, "cpl_key_b"))).toBe(KEY_B);
  });

  it("removes only the key files it names, and a take or a release every one it does not write", () => {
    const w = world();
    const home = w.home("alice");
    const keys = [
      { id: "cpl_key_a", content: KEY_A },
      { id: "cpl_key_b", content: KEY_B },
    ];
    expect(
      w.run({ home, fence: { kind: "take", generation: GEN_A }, writes: [], keys, removes: [] })
        .status,
    ).toBe(0);
    const pruned = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [{ provider: "claude", content: "subscription" }],
      removes: [],
      removedKeys: ["cpl_key_a"],
    });
    expect(pruned.status, pruned.stderr).toBe(0);
    expect(existsSync(keyFile(home, "cpl_key_a"))).toBe(false);
    expect(read(keyFile(home, "cpl_key_b"))).toBe(KEY_B);
    expect(read(join(home, ".claude/.credentials.json"))).toBe("subscription");
    const released = w.run({
      home,
      fence: { kind: "release", generation: GEN_A },
      writes: [],
      removes: [],
    });
    expect(released.status, released.stderr).toBe(0);
    expect(existsSync(join(home, CLAUDE_KEY_DIR))).toBe(false);
    mkdirSync(join(home, CLAUDE_KEY_DIR), { recursive: true });
    writeFileSync(keyFile(home, "cpl_left"), KEY_A);
    const retaken = w.run({
      home,
      fence: { kind: "take", generation: GEN_B },
      writes: [],
      keys: [{ id: "cpl_key_c", content: KEY_B }],
      removes: [],
    });
    expect(retaken.status, retaken.stderr).toBe(0);
    expect(readdirSync(join(home, CLAUDE_KEY_DIR))).toEqual(["cpl_key_c"]);
  });

  it("refuses a directory at a key's name, writing nothing, and replaces a name with another link", () => {
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({ home, fence: { kind: "take", generation: GEN_A }, writes: [], removes: [] }).status,
    ).toBe(0);
    mkdirSync(keyFile(home, "cpl_dir"), { recursive: true });
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "github", content: "gh" }],
        keys: [{ id: "cpl_dir", content: KEY_A }],
        removes: [],
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.claudeKeyUnusable);
    expect(existsSync(join(home, ".config/gh/hosts.yml"))).toBe(false);
    expect(readdirSync(keyFile(home, "cpl_dir"))).toEqual([]);
    const saved = join(w.root, "saved-key");
    writeFileSync(saved, "saved state");
    linkSync(saved, keyFile(home, "cpl_linked"));
    const replaced = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [],
      keys: [{ id: "cpl_linked", content: KEY_A }],
      removes: [],
    });
    expect(replaced.status, replaced.stderr).toBe(0);
    expect(read(saved)).toBe("saved state");
    expect(read(keyFile(home, "cpl_linked"))).toBe(KEY_A);
    expect(lstatSync(keyFile(home, "cpl_linked")).nlink).toBe(1);
    expect(readdirSync(join(home, CLAUDE_KEY_DIR)).toSorted()).toEqual(["cpl_dir", "cpl_linked"]);
  });

  it("never puts a key under a linked .claude (a dotfiles checkout), and refuses a linked key directory", () => {
    const w = world();
    const home = w.home("alice");
    const dotfiles = join(home, "dotfiles/claude");
    mkdirSync(dotfiles, { recursive: true });
    symlinkSync(dotfiles, join(home, ".claude"));
    const placed = w.run({
      home,
      fence: { kind: "take", generation: GEN_A },
      writes: [],
      keys: [{ id: "cpl_key_a", content: KEY_A }],
      removes: [],
    });
    expect(placed.status, placed.stderr).toBe(0);
    expect(read(keyFile(home, "cpl_key_a"))).toBe(KEY_A);
    expect(readdirSync(dotfiles)).toEqual([]);
    for (const linked of [".sealant", CLAUDE_KEY_DIR]) {
      const v = world();
      const other = v.home("bob");
      const inside = join(other, "dotfiles/sealant");
      mkdirSync(inside, { recursive: true });
      mkdirSync(dirname(join(other, linked)), { recursive: true });
      symlinkSync(inside, join(other, linked));
      expect(
        v.run({
          home: other,
          fence: { kind: "take", generation: GEN_A },
          writes: [],
          keys: [{ id: "cpl_key_a", content: KEY_A }],
          removes: [],
        }).status,
        linked,
      ).toBe(HOME_SCRIPT_EXIT.claudeKeyUnusable);
      expect(readdirSync(inside), linked).toEqual([]);
      writeFileSync(join(inside, "cpl_key_a"), "theirs");
      const released = v.run({
        home: other,
        fence: { kind: "release-unfenced" },
        writes: [],
        removes: [],
      });
      expect(released.status, released.stderr).toBe(0);
      expect(read(join(inside, "cpl_key_a")), linked).toBe("theirs");
    }
  });

  it("never rewrites a kept key's file, and writes it again only once it is gone", () => {
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [],
        keys: [{ id: "cpl_key_a", content: KEY_A }],
        removes: [],
      }).status,
    ).toBe(0);
    const inode = lstatSync(keyFile(home, "cpl_key_a")).ino;
    const kept = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [],
      keptKeys: [{ id: "cpl_key_a", content: "a different payload" }],
      removes: [],
    });
    expect(kept.status, kept.stderr).toBe(0);
    expect(read(keyFile(home, "cpl_key_a"))).toBe(KEY_A);
    expect(lstatSync(keyFile(home, "cpl_key_a")).ino).toBe(inode);
    rmSync(keyFile(home, "cpl_key_a"));
    const restored = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [],
      keptKeys: [{ id: "cpl_key_a", content: KEY_A }],
      removes: [],
    });
    expect(restored.status, restored.stderr).toBe(0);
    expect(read(keyFile(home, "cpl_key_a"))).toBe(KEY_A);
    expect(mode(keyFile(home, "cpl_key_a"))).toBe(0o600);
    expect(readdirSync(join(home, CLAUDE_KEY_DIR))).toEqual(["cpl_key_a"]);
  });

  it("refuses a placement id that is not one", () => {
    expect(() =>
      buildHomeCredentialScript({
        home: "/home/alice",
        fence: { kind: "held", generation: GEN_A },
        token: "1",
        writes: [],
        removes: [],
        claudeKeys: { writes: ["../.credentials.json"], removes: [] },
      }),
    ).toThrow(/placement id/);
  });
});

forEachShell("a whole-file login with another hard link", () => {
  it("is refused once opened, before any login is written, leaving no empty file behind", () => {
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "codex", content: "{}" }],
        removes: [],
      }).status,
    ).toBe(0);
    mkdirSync(join(home, ".claude"));
    const saved = join(w.root, "saved-credentials.json");
    writeFileSync(saved, "saved state");
    linkSync(saved, join(home, ".claude/.credentials.json"));
    // A write under the hold: no release follows it to clean up.
    const result = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [
        { provider: "github", content: "gh" },
        { provider: "claude", content: "claude" },
      ],
      removes: [],
    });
    expect(result.status).toBe(HOME_SCRIPT_EXIT.claudeLoginUnusable);
    expect(read(saved)).toBe("saved state");
    // Checked before anything was written: GitHub's file, which the check made, is gone again.
    expect(existsSync(join(home, ".config/gh/hosts.yml"))).toBe(false);
  });

  it("never keeps a refresh's whole-file login from landing when pi's or opencode's file is refused", () => {
    const COPY = "sealant-copy-cannot-refresh";
    const entry = (access: string) =>
      JSON.stringify({ type: "oauth", access, refresh: COPY, expires: 1, accountId: "acc_1" });
    const w = world();
    const home = w.home("alice");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [
          { provider: "codex", content: "codex-v1" },
          { provider: "pi", content: entry("pi-v1") },
          { provider: "opencode", content: entry("oc-v1") },
        ],
        removes: [],
      }).status,
    ).toBe(0);
    // A capture brought a second name for opencode's auth.json back.
    linkSync(join(home, ".local/share/opencode/auth.json"), join(w.root, "saved-auth.json"));
    const pushed = w.run({
      home,
      fence: { kind: "held", generation: GEN_A },
      writes: [
        { provider: "codex", content: "codex-v2" },
        { provider: "pi", content: entry("pi-v2") },
        { provider: "opencode", content: entry("oc-v2") },
      ],
      removes: [],
    });
    expect(pushed.status).toBe(HOME_SCRIPT_EXIT.opencodeLoginOutside);
    expect(read(join(home, ".codex/auth.json"))).toBe("codex-v2");
    expect(read(join(w.root, "saved-auth.json"))).toContain("oc-v1");
  });

  it("answers each provider's file, and a directory there, with that provider's exit", () => {
    const w = world();
    const home = w.home("bob");
    expect(
      w.run({
        home,
        fence: { kind: "take", generation: GEN_A },
        writes: [{ provider: "codex", content: "{}" }],
        removes: [],
      }).status,
    ).toBe(0);
    const other = join(w.root, "other-hosts.yml");
    writeFileSync(other, "theirs");
    mkdirSync(join(home, ".config/gh"), { recursive: true });
    linkSync(other, join(home, ".config/gh/hosts.yml"));
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "github", content: "gh" }],
        removes: [],
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.githubLoginUnusable);
    expect(read(other)).toBe("theirs");
    rmSync(join(home, ".codex/auth.json"));
    mkdirSync(join(home, ".codex/auth.json"));
    expect(
      w.run({
        home,
        fence: { kind: "held", generation: GEN_A },
        writes: [{ provider: "codex", content: "{}" }],
        removes: [],
      }).status,
    ).toBe(HOME_SCRIPT_EXIT.codexLoginUnusable);
  });
});

forEachShell(
  "leftovers of a release that removed only some logins (an older API in a rolling deploy)",
  () => {
    const COPY = "sealant-copy-cannot-refresh";
    const entry = (access: string) =>
      JSON.stringify({ type: "oauth", access, refresh: COPY, expires: 1, accountId: "acc_1" });

    /** A home whose claude, pi and opencode logins were put, then released by an older release. */
    const leftBehind = () => {
      const w = world();
      const home = w.home("alice");
      expect(
        w.run({
          home,
          fence: { kind: "take", generation: GEN_A },
          writes: [
            { provider: "claude", content: "alice" },
            { provider: "pi", content: entry("at-alice-pi") },
            { provider: "opencode", content: entry("at-alice-oc") },
          ],
          removes: [],
        }).status,
      ).toBe(0);
      // The older release: the whole-file logins and the marker removed, pi's and opencode's
      // copies left, and the record dropped.
      rmSync(join(home, ".claude/.credentials.json"));
      rmSync(w.markerPath(home));
      return { w, home };
    };

    it("are removed by the next take, which clears every login it does not write", () => {
      const { w, home } = leftBehind();
      const taken = w.run({
        home,
        fence: { kind: "take", generation: GEN_B },
        writes: [{ provider: "codex", content: "{}" }],
        // What the API's take removes: every provider it does not write.
        removes: ["claude", "github", "pi", "opencode"],
      });
      expect(taken.status, taken.stderr).toBe(0);
      expect(read(join(home, ".pi/agent/auth.json"))).not.toContain("at-alice-pi");
      expect(read(join(home, ".local/share/opencode/auth.json"))).not.toContain("at-alice-oc");
    });

    it("are removed by the next release, recorded or not", () => {
      const { w, home } = leftBehind();
      const released = w.run({
        home,
        fence: { kind: "release-unfenced" },
        writes: [],
        removes: [],
      });
      expect(released.status, released.stderr).toBe(0);
      expect(read(join(home, ".pi/agent/auth.json"))).not.toContain("at-alice-pi");
      expect(read(join(home, ".local/share/opencode/auth.json"))).not.toContain("at-alice-oc");
    });
  },
);
