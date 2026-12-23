/**
 * Writing a person's logins into one home of a running workspace (docs/connected-accounts-design.md
 * §6c). One home holds one person's logins; the files are owned by the home's owner, mode 0600, so
 * the person's own processes read them and nobody else's are pointed at them. One control-channel
 * exec per call writes and removes every file the call names. A login is never in any process's
 * argv or environment, at any step (sealantd publishes argv in `processStarted`, and `/proc` shows
 * both): the exec reads the payloads on its stdin, which sealantd does not record for a process; the
 * root half hands them to the owner's half through a here-document on its stdin; the owner's half
 * hands each to `base64` or `node` through a here-document of its own.
 */
import { createHash, randomBytes } from "node:crypto";

import { CLAUDE_KEY_DIR } from "@sealant/db";
import { ControlErrorCode } from "@sealant/runtime-protocol";
import { Effect, Stream } from "effect";

import { FIXED_SYSTEM_PATH } from "../buildkit/person-layout.js";
import {
  SealantControlError,
  SealantRuntime,
  type SealantError,
  type SealantSession,
  type SealantTarget,
} from "../sealantd/runtime/service.js";

/**
 * A SealantControlError keeps the daemon's code as a number (a newer daemon may send one this
 * client does not know), so the code it is compared with is a number too.
 */
const PROCESS_NOT_FOUND: number = ControlErrorCode.PROCESS_NOT_FOUND;

/** The providers a home holds logins for. */
export type HomeCredentialProvider = WholeFileProvider | MergedLoginProvider;

/** Where each provider's login lives, relative to the home. */
export const HOME_CREDENTIAL_FILES: Readonly<Record<HomeCredentialProvider, string>> = {
  claude: ".claude/.credentials.json",
  codex: ".codex/auth.json",
  github: ".config/gh/hosts.yml",
  antigravity: ".gemini/antigravity-cli/antigravity-oauth-token",
  pi: ".pi/agent/auth.json",
  opencode: ".local/share/opencode/auth.json",
};

const PLACEMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * pi's and opencode's ChatGPT logins: ONE entry each in the tool's own
 * `auth.json`, which also holds the person's other logins, so the file is merged, never replaced.
 * The entry's key: `openai-codex` for pi, `openai` for opencode.
 */
export const HOME_MERGED_LOGINS: Readonly<Record<MergedLoginProvider, string>> = {
  pi: "openai-codex",
  opencode: "openai",
};

export type MergedLoginProvider = "pi" | "opencode";

export const isMergedLogin = (provider: HomeCredentialProvider): provider is MergedLoginProvider =>
  provider === "pi" || provider === "opencode";

/** The refresh token every copy carries (`CODEX_COPY_REFRESH_TOKEN` in @sealant/credentials). */
const COPY_REFRESH_TOKEN = "sealant-copy-cannot-refresh";

/**
 * Writes (`put`) or removes (`scrub`) one merged login entry, as the home's owner, in place.
 * `argv`: the file, the entry's key, the home, the mode; a put reads the entry's JSON, base64, on
 * stdin (never argv or the environment); `root=1` for root's own home.
 *
 * - The file is followed through every link to where it really is (a link whose target does not
 *   exist yet included: Mend's person layout reaches opencode's `auth.json` through its saved data
 *   directory and back to `~/.mend/opencode/auth.json`). In a person's home that place must be
 *   inside the home and outside `/workspace`, and the file must have one link, so a login never
 *   lands in saved state: a put elsewhere exits `outside`.
 * - A put whose file cannot be reached, opened or written as a regular file (a directory there,
 *   the owner's permissions), or whose entry is not JSON, exits `unusable`. A scrub has nothing of
 *   sealant's to remove in any of these cases (outside the home, unreachable, not a regular file)
 *   and exits 0.
 * - A put writes the entry only when there is none or it is a copy (its refresh token is
 *   `sealant-copy-cannot-refresh`): a login the person made inside pi or opencode stays (Mend's
 *   ADR 0016 decision 8a), and the put exits `personalLoginKept`. A scrub removes the entry only when it is a copy. A
 *   file that is not a JSON object is left as it is (a put exits `personalLoginKept` there too).
 * - Written in place (truncate and write), never through a rename, mode 0600; every other entry
 *   kept.
 */
const MERGED_LOGIN_PROGRAM_EXIT = { outside: 3, unusable: 4, personalLoginKept: 5 } as const;

export const MERGED_LOGIN_PROGRAM = [
  `const fs=require("fs"),path=require("path"),[file,key,home,mode]=process.argv.slice(1),C=${JSON.stringify(COPY_REFRESH_TOKEN)},put=mode==="put";`,
  `let entry;if(put){try{entry=JSON.parse(Buffer.from(fs.readFileSync(0,"utf8").trim(),"base64").toString("utf8"))}catch{process.exit(${MERGED_LOGIN_PROGRAM_EXIT.unusable})}}`,
  // Launches carry a single-key file. A put or a push into a held home carries just its entry.
  `if(put&&entry?.[key])entry=entry[key];`,
  `function resolve(p){for(let i=0;i<40;i++){let st;try{st=fs.lstatSync(p)}catch(e){if(e.code!=="ENOENT")throw e;return path.join(fs.realpathSync(path.dirname(p)),path.basename(p))}`,
  `if(!st.isSymbolicLink())return fs.realpathSync(p);p=path.resolve(fs.realpathSync(path.dirname(p)),fs.readlinkSync(p))}throw new Error("too many links")}`,
  `let real;try{real=resolve(file)}catch{process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.unusable}:0)}`,
  `if(process.env.root!=="1"&&(!real.startsWith(home+"/")||real.startsWith("/workspace/")))process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.outside}:0);`,
  `const F=fs.constants;let fd;try{fd=fs.openSync(real,F.O_RDWR|F.O_NOFOLLOW|(put?F.O_CREAT:0),0o600)}catch{process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.unusable}:0)}`,
  `const st=fs.fstatSync(fd);if(!st.isFile())process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.unusable}:0);if(put&&st.nlink>1)process.exit(${MERGED_LOGIN_PROGRAM_EXIT.outside});`,
  `let raw=fs.readFileSync(fd,"utf8"),v;if(raw.trim()==="")v={};else{try{v=JSON.parse(raw)}catch{process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept}:0)}}`,
  `if(v===null||typeof v!=="object"||Array.isArray(v))process.exit(put?${MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept}:0);`,
  `const prior=v[key],copy=prior!==null&&typeof prior==="object"&&prior.refresh===C;`,
  `if(put){if(prior!==undefined&&!copy)process.exit(${MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept});v[key]=entry}else{if(!copy)process.exit(0);delete v[key]}`,
  `const out=Buffer.from(JSON.stringify(v,null,2));fs.ftruncateSync(fd,0);fs.writeSync(fd,out,0,out.length,0);fs.fchmodSync(fd,0o600);fs.closeSync(fd)`,
].join("");

/** A home's absolute path inside the executor, as the caller names it. */
const HOME_PATTERN = /^(\/[A-Za-z0-9._-]+)+$/;

/**
 * Why `home` cannot be a home, or `undefined` when it can: an absolute, normalised path (no `.`
 * or `..` segment, no empty segment, no trailing slash) of safe characters, never `/` and never
 * under `/workspace` (the worktree and the saved harness home, which captures save).
 */
export const homePathProblem = (home: string): string | undefined => {
  if (!HOME_PATTERN.test(home)) {
    return "A home is an absolute path of letters, digits, '.', '_', '-' and '/'.";
  }
  const segments = home.split("/").slice(1);
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "A home is a normalised path, with no '.' or '..' segment.";
  }
  if (segments[0] === "workspace") {
    return "A home is never under /workspace: everything there is saved with the workspace.";
  }
  return undefined;
};

/** The owner a created home is given (create-time homes; a later write takes the directory's). */
export interface HomeOwner {
  readonly uid: number;
  readonly gid: number;
}

/**
 * Where the executor keeps each home's hold, outside every home and every capture root, root's
 * only: `<dir>/<key>.generation` holds the generation of the hold that wrote it, and
 * `<dir>/<key>.lock` is the lock every write into the home takes. A person cannot remove their own
 * home's marker by cleaning their home, and nobody but root can forge one.
 */
export const HOME_STATE_DIR = "/run/sealant-homes";

/** The file name stem a home's marker and lock share. */
export const homeStateKey = (home: string): string =>
  createHash("sha256").update(home, "utf8").digest("hex").slice(0, 32);

const GENERATION_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;

/** A fresh generation for a hold. */
export const newHomeGeneration = (): string => randomBytes(16).toString("hex");

/** A launch's generation for its credentialsHome: the same for every delivery of the run. */
export const launchHomeGeneration = (runId: string): string =>
  createHash("sha256").update(`sealant-launch-home\n${runId}`, "utf8").digest("hex").slice(0, 32);

/**
 * Which hold a write belongs to, checked against the home's marker in the executor, under the
 * home's lock, together with the write itself: nothing can change the marker between the check and
 * the write, and a write that runs late (a timed-out exec the executor ran anyway) either still
 * belongs to the hold or writes nothing.
 */
export type HomeWriteFence =
  /**
   * The first write of a hold: the home must carry no marker, or this generation's (a launch that
   * is delivered again writes again); this write makes it.
   */
  | { readonly kind: "take"; readonly generation: string }
  /** A write under a hold: the marker must name this generation. */
  | { readonly kind: "held"; readonly generation: string }
  /**
   * A release: removes every login file sealant names, and the marker, when the marker is absent or
   * names `generation`.
   */
  | { readonly kind: "release"; readonly generation: string }
  /** A release of a home sealant holds no record of: it removes them whatever the marker says. */
  | { readonly kind: "release-unfenced" };

const isRelease = (fence: HomeWriteFence): boolean =>
  fence.kind === "release" || fence.kind === "release-unfenced";

export interface HomeCredentialScriptInput {
  readonly home: string;
  readonly fence: HomeWriteFence;
  /**
   * This exec's fencing token, issued under the home's database lock (digits; a launch's take
   * presents `0`, as nothing precedes it). The executor keeps the highest token it has let through
   * for the home (`<key>.hw`, never deleted) and refuses a lower one: a late exec from before any
   * later write, take or release writes nothing.
   */
  readonly token: string;
  /**
   * Make the home, owned by this uid and gid with mode 0700 and seeded from the skeleton, when it
   * does not exist. Without it a missing home is refused (`missing`).
   */
  readonly createWithOwner?: HomeOwner;
  /** The directory a created home is seeded from (default `/etc/skel`; absolute, safe characters). */
  readonly skel?: string;
  /** Files to write, each a provider's login (already the copy sealant injects), in stdin order. */
  readonly writes: readonly HomeCredentialProvider[];
  /** Providers whose login file is removed (a release removes them all). */
  readonly removes: readonly HomeCredentialProvider[];
  /**
   * Claude key placements by id, at `CLAUDE_KEY_DIR/<id>`: keys to write, in stdin order after the
   * files; kept keys, written (after those) only where the file is missing; keys to remove.
   */
  readonly claudeKeys?: {
    readonly writes: readonly string[];
    readonly restores?: readonly string[];
    readonly removes: readonly string[];
  };
  /**
   * How long the script waits for another write into the same home (default 10 s): shorter than
   * the 15 s the caller waits for the exec, so contention answers busy, never unconfirmed.
   */
  readonly lockWaitSeconds?: number;
  /** Where markers and locks live (default `HOME_STATE_DIR`; absolute, safe characters). */
  readonly stateDir?: string;
  /** For tests: the uid a home's parent must belong to (default 0, root). */
  readonly parentOwnerUid?: number;
  /** For tests: the owner's half's PATH (default the fixed system PATH, where images keep node). */
  readonly ownerPath?: string;
  /** For tests: the node command (default `node`). */
  readonly nodeCommand?: string;
}

/** Exit codes the script answers a refusal with. */
export const HOME_SCRIPT_EXIT = {
  /** A component of the home's path is a link, or a login directory links outside the home. */
  linkOnTheWay: 73,
  /** The home does not exist, or is not a directory. */
  missing: 74,
  /** stdin ended before every payload was read. */
  shortPayload: 75,
  /** The home's marker does not match this write's hold: released or taken since it was issued. */
  fenced: 76,
  /** The image has no `flock` or `setpriv` (util-linux). */
  noLock: 77,
  /** Another write into the home held its lock for too long. */
  busy: 78,
  /**
   * The home is not one sealant writes into: root's other than `/root`, or in a parent the person
   * could rename it in (not root's, or group- or world-writable without the sticky bit).
   */
  untrusted: 79,
  /** The executor cannot run a process as the home's owner (`setpriv` refused). */
  cannotDrop: 80,
  /**
   * The image has no `node` on the owner's PATH, which pi's and opencode's logins are merged with,
   * and the put writes one, or a login file to remove exists: refused, never skipped, so no earlier
   * holder's copy is left behind.
   */
  noNode: 81,
  /** pi's `auth.json` could not be written: not a regular file the owner can write, or node failed. */
  piLoginUnusable: 82,
  /** opencode's `auth.json` could not be written, likewise. */
  opencodeLoginUnusable: 83,
  /** pi's `auth.json` really is outside the home, under `/workspace`, or has another hard link. */
  piLoginOutside: 84,
  /** opencode's `auth.json` likewise (a plain file in Mend's saved data directory, for one). */
  opencodeLoginOutside: 85,
  /**
   * Claude's login file, once opened for the write, is not a regular file (a directory there), or
   * has another hard link (a name for it elsewhere, in saved state or someone else's), or could not
   * be opened as the home's owner: nothing is written into it.
   */
  claudeLoginUnusable: 86,
  /** Codex's `auth.json` likewise. */
  codexLoginUnusable: 87,
  /** GitHub's `hosts.yml` likewise. */
  githubLoginUnusable: 88,
  /**
   * The key directory (`CLAUDE_KEY_DIR`), or a component of it, is a link or not a directory, or a
   * key's name there is a directory: no key is written.
   */
  claudeKeyUnusable: 89,
  /** Antigravity's `antigravity-oauth-token` is not a regular single-link writable file. */
  antigravityLoginUnusable: 94,
} as const;

const KEPT_LOGINS_BASE = 90;
const KEPT_LOGIN_BITS: Readonly<Record<MergedLoginProvider, number>> = { pi: 1, opencode: 2 };
const MERGED_LOGIN_PROVIDERS: readonly MergedLoginProvider[] = ["pi", "opencode"];

export const KEPT_LOGINS_EXIT = {
  encode: (kept: readonly MergedLoginProvider[]): number =>
    KEPT_LOGINS_BASE +
    MERGED_LOGIN_PROVIDERS.filter((provider) => kept.includes(provider)).reduce(
      (bits, provider) => bits + KEPT_LOGIN_BITS[provider],
      0,
    ),
  decode: (exitCode: number): readonly MergedLoginProvider[] | undefined => {
    const bits = exitCode - KEPT_LOGINS_BASE;
    if (bits < 1 || bits > 3) return undefined;
    return MERGED_LOGIN_PROVIDERS.filter((provider) => (bits & KEPT_LOGIN_BITS[provider]) !== 0);
  },
  shellInit: "kept=0",
  shellKeep: (provider: MergedLoginProvider): string =>
    `kept=$((kept + ${String(KEPT_LOGIN_BITS[provider])}))`,
  shellExit: `if [ "$kept" != 0 ]; then exit $((${String(KEPT_LOGINS_BASE)} + kept)); fi`,
} as const;

export const homeLoginsKept = (
  exitCode: number | undefined,
): readonly HomeCredentialProvider[] | undefined => {
  if (exitCode === 0) return [];
  return exitCode === undefined ? undefined : KEPT_LOGINS_EXIT.decode(exitCode);
};

/** The exit a whole-file login's write answers when its file is unusable, per provider. */
const FILE_EXITS: Readonly<Record<WholeFileProvider, number>> = {
  claude: HOME_SCRIPT_EXIT.claudeLoginUnusable,
  codex: HOME_SCRIPT_EXIT.codexLoginUnusable,
  github: HOME_SCRIPT_EXIT.githubLoginUnusable,
  antigravity: HOME_SCRIPT_EXIT.antigravityLoginUnusable,
};

/** The first descriptor the owner's half opens a whole-file login on (one each, at most four). */
const FIRST_LOGIN_FD = 3;

/** The exits a merged login's write or removal answers for each provider. */
const MERGED_EXITS: Readonly<
  Record<MergedLoginProvider, { readonly unusable: number; readonly outside: number }>
> = {
  pi: { unusable: HOME_SCRIPT_EXIT.piLoginUnusable, outside: HOME_SCRIPT_EXIT.piLoginOutside },
  opencode: {
    unusable: HOME_SCRIPT_EXIT.opencodeLoginUnusable,
    outside: HOME_SCRIPT_EXIT.opencodeLoginOutside,
  },
};

const quote = (value: string): string => `'${value}'`;

const parentsOf = (file: string): readonly string[] => {
  const segments = file.split("/").slice(0, -1);
  return segments.map((_, index) => segments.slice(0, index + 1).join("/"));
};

const READ_MARK = `mark=0; if [ -e "$hw" ]; then mark=$(cat "$hw"); case "$mark" in ''|*[!0-9]*) exit ${HOME_SCRIPT_EXIT.fenced} ;; esac; fi`;
const RAISE_MARK = `printf '%s' "$token" > "$hw.tmp"; mv -f "$hw.tmp" "$hw"`;

const raiseMarkOfMissingHome = (): string =>
  `${READ_MARK}; if [ "$token" -lt "$mark" ]; then exit ${HOME_SCRIPT_EXIT.fenced}; fi; ${RAISE_MARK}; `;

const readPayload = (index: number): string =>
  `unset p${index}; IFS= read -r p${index} || [ -n "$p${index}" ] || exit ${HOME_SCRIPT_EXIT.shortPayload}`;

/** The base64 payload lines a script reads, one per write, in order. */
export const homeScriptStdin = (contents: readonly string[]): string =>
  contents.map((content) => `${Buffer.from(content, "utf8").toString("base64")}\n`).join("");

/**
 * The shell script that writes and removes one home's login files, in one exec. Paths are
 * validated before they reach it (`homePathProblem`; the relative paths are sealant's own), so
 * single quotes suffice.
 *
 * As root:
 * 1. Every payload is read before anything is checked: a script whose stdin arrives late decides
 *    only once it has all of it, under the lock.
 * 2. No component of the home's path may be a link.
 * 3. The home's lock (`flock`) is held from the fence check to the last write, so a release or a
 *    take of the home runs wholly before or wholly after this write.
 * 4. A missing home is made (when its owner is given): root makes only the home directory itself,
 *    in a parent the person cannot write, and gives it to them.
 * 5. The fence: the exec's token must be at least the home's high-water mark, and the marker must
 *    be the hold's (see `HomeWriteFence`). The mark is raised to the token.
 *
 * As the home's owner (`setpriv`), for a home that is not root's: everything inside the home. The
 * person owns the home and can swap any entry in it for a link at any moment, so nothing in it is
 * touched with root's rights: the kernel refuses whatever they could not do themselves.
 * 6. A login directory that is a link must lead inside the home (a dotfiles checkout's `.claude`),
 *    never out of it; in root's own home (the shared layout links `~/.claude`) links are kept. The
 *    key directory (`CLAUDE_KEY_DIR`) is reached through no link at all, in any home.
 * 7. The writes and removals; files are 0600 and the person's, as is every directory made for them.
 */
export const buildHomeCredentialScript = (input: HomeCredentialScriptInput): string => {
  const problem = homePathProblem(input.home);
  if (problem !== undefined) {
    throw new Error(`Refusing to write credentials into '${input.home}': ${problem}`);
  }
  const generation = input.fence.kind === "release-unfenced" ? undefined : input.fence.generation;
  if (generation !== undefined && !GENERATION_PATTERN.test(generation)) {
    throw new Error("A home's generation is 8 to 64 letters, digits, '_' or '-'.");
  }
  if (!/^[0-9]{1,18}$/.test(input.token)) {
    throw new Error("A fencing token is up to 18 digits.");
  }
  const wait = input.lockWaitSeconds ?? 10;
  if (!Number.isInteger(wait) || wait < 0) {
    throw new Error("A lock wait is a non-negative whole number of seconds.");
  }
  const home = input.home;
  const key = homeStateKey(home);
  const stateDir = input.stateDir ?? HOME_STATE_DIR;
  if (!HOME_PATTERN.test(stateDir)) {
    throw new Error(`A state directory is an absolute path of safe characters: '${stateDir}'.`);
  }
  const skel = input.skel ?? "/etc/skel";
  if (!HOME_PATTERN.test(skel)) {
    throw new Error(`A skeleton directory is an absolute path of safe characters: '${skel}'.`);
  }
  const ownerPath = input.ownerPath ?? FIXED_SYSTEM_PATH;
  const node = input.nodeCommand ?? "node";
  if (!/^[A-Za-z0-9._-]+$/.test(node)) {
    throw new Error("A node command is a bare command name.");
  }
  if (!/^\/[A-Za-z0-9._/-]*(:\/[A-Za-z0-9._/-]*)*$/.test(ownerPath)) {
    throw new Error(`An owner PATH is ':'-separated absolute paths of safe characters.`);
  }
  const keyWrites = input.claudeKeys?.writes ?? [];
  const keyRestores = input.claudeKeys?.restores ?? [];
  const keyRemoves = input.claudeKeys?.removes ?? [];
  const keys = [
    ...keyWrites.map((id) => ({ id, restore: false })),
    ...keyRestores.map((id) => ({ id, restore: true })),
  ].map((entry, k) => ({ ...entry, index: input.writes.length + k }));
  for (const id of [...keyWrites, ...keyRestores, ...keyRemoves]) {
    if (!PLACEMENT_ID_PATTERN.test(id)) {
      throw new Error(`A placement id is 1 to 64 letters, digits, '_' or '-': '${id}'.`);
    }
  }
  const payloads = [...input.writes.map((_, index) => index), ...keys.map(({ index }) => index)];
  const lines: string[] = ["set -eu", "umask 077", `home=${quote(home)}`, `token=${input.token}`];

  // 1. Every payload first, into shell variables, never exported: each is unset before its read, as
  //    `read` keeps the export of a variable of that name the exec inherited. The owner's half gets
  //    them on its stdin, never through argv or the environment.
  lines.push(...payloads.map(readPayload));

  // 2. No link on the way to the home.
  lines.push("p=");
  for (const segment of home.split("/").slice(1)) {
    lines.push(`p="$p/${segment}"; if [ -L "$p" ]; then exit ${HOME_SCRIPT_EXIT.linkOnTheWay}; fi`);
  }

  // 3. The home's lock, held to the end.
  lines.push(
    `command -v flock >/dev/null 2>&1 || exit ${HOME_SCRIPT_EXIT.noLock}`,
    `command -v setpriv >/dev/null 2>&1 || exit ${HOME_SCRIPT_EXIT.noLock}`,
    `st=${quote(stateDir)}; (umask 022; mkdir -p "$st"); chmod 700 "$st"`,
    `m="$st/${key}.generation"`,
    `hw="$st/${key}.hw"`,
    `exec 9>"$st/${key}.lock"`,
    `flock -w ${wait} 9 || exit ${HOME_SCRIPT_EXIT.busy}`,
  );

  // 4. The home itself: root makes the directory, nothing in it, and only in a parent the person
  //    cannot rename it in (so the home root checks is the home it writes for).
  const parentOwner = input.parentOwnerUid ?? 0;
  if (!Number.isInteger(parentOwner) || parentOwner < 0) {
    throw new Error("A parent owner is a non-negative integer uid.");
  }
  lines.push(
    "seed=",
    `trusted_parent() { par=$(dirname "$home"); [ -d "$par" ] && [ ! -L "$par" ] || exit ${HOME_SCRIPT_EXIT.untrusted}; po=$(stat -c %u "$par"); pm=$(stat -c %a "$par"); [ "$po" = ${parentOwner} ] || exit ${HOME_SCRIPT_EXIT.untrusted}; if [ $(( 0$pm & 022 )) -ne 0 ] && [ $(( 0$pm & 01000 )) -eq 0 ]; then exit ${HOME_SCRIPT_EXIT.untrusted}; fi; }`,
  );
  if (input.createWithOwner === undefined) {
    lines.push(
      `if [ ! -d "$home" ]; then ${payloads.length === 0 ? raiseMarkOfMissingHome() : ""}exit ${HOME_SCRIPT_EXIT.missing}; fi`,
    );
  } else {
    const { uid, gid } = input.createWithOwner;
    if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) {
      throw new Error("A home's owner is a non-negative integer uid and gid.");
    }
    lines.push(
      `if [ ! -e "$home" ] && [ ! -L "$home" ]; then (umask 022; mkdir -p "$(dirname "$home")"); trusted_parent; mkdir -m 700 "$home"; chown -h ${uid}:${gid} "$home"; seed=1; fi`,
      `if [ -L "$home" ] || [ ! -d "$home" ]; then exit ${HOME_SCRIPT_EXIT.missing}; fi`,
    );
  }
  lines.push(
    "trusted_parent",
    `uid=$(stat -c %u "$home"); gid=$(stat -c %g "$home")`,
    // Root's own home is `/root` alone: anything else root owns is not a person's home.
    `if [ "$uid" = 0 ] && [ "$home" != /root ]; then exit ${HOME_SCRIPT_EXIT.untrusted}; fi`,
    `held=; if [ -f "$m" ]; then held=$(cat "$m"); fi`,
    // A mark that is not a number (a write cut short) refuses every token, never lets one through.
    READ_MARK,
  );

  // 5. The fence: a token below the mark, or another hold's marker, writes nothing; a take its own
  //    hold already made (a launch delivered again after a later write) is done.
  lines.push(
    `if [ "$token" -lt "$mark" ]; then ${input.fence.kind === "take" ? `if [ "$held" = ${quote(input.fence.generation)} ]; then exit 0; fi; ` : ""}exit ${HOME_SCRIPT_EXIT.fenced}; fi`,
  );
  switch (input.fence.kind) {
    case "take":
      lines.push(
        `if [ -n "$held" ] && [ "$held" != ${quote(input.fence.generation)} ]; then exit ${HOME_SCRIPT_EXIT.fenced}; fi`,
      );
      break;
    case "held":
      lines.push(
        `if [ "$held" != ${quote(input.fence.generation)} ]; then exit ${HOME_SCRIPT_EXIT.fenced}; fi`,
      );
      break;
    case "release":
      lines.push(
        `if [ -n "$held" ] && [ "$held" != ${quote(input.fence.generation)} ]; then exit ${HOME_SCRIPT_EXIT.fenced}; fi`,
      );
      break;
    case "release-unfenced":
      break;
  }
  const removes: readonly HomeCredentialProvider[] = isRelease(input.fence)
    ? [...HOME_FILE_PROVIDERS, ...MERGED_LOGIN_PROVIDERS]
    : input.removes.filter((provider) => !input.writes.includes(provider));
  // A merged login to remove that exists cannot be removed without node: refused, never skipped,
  // so an earlier holder's copy is never left behind for the next one (fail closed).
  const mergedRemovals = removes.filter(isMergedLogin);
  // The owner's half must be able to run before the hold changes: a home whose owner cannot be
  // dropped to is unusable, and leaves no marker behind.
  lines.push(
    `if [ "$(id -u)" = 0 ]; then g=--clear-groups; else g=--keep-groups; fi`,
    `if [ "$uid" != 0 ]; then env -i PATH=${ownerPath} setpriv --reuid="$uid" --regid="$gid" "$g" true || exit ${HOME_SCRIPT_EXIT.cannotDrop}; fi`,
    // pi's and opencode's logins are merged with node, found on the owner's half's PATH: a put
    // that names one needs it, and so does a removal whose file exists.
    `hn=0; env -i PATH=${ownerPath} sh -c 'command -v ${node}' >/dev/null 2>&1 && hn=1`,
    ...(input.writes.some(isMergedLogin)
      ? [`[ "$hn" = 1 ] || exit ${HOME_SCRIPT_EXIT.noNode}`]
      : []),
    ...mergedRemovals.map(
      (provider) =>
        `if [ "$hn" != 1 ] && { [ -e "$home/${HOME_CREDENTIAL_FILES[provider]}" ] || [ -L "$home/${HOME_CREDENTIAL_FILES[provider]}" ]; }; then exit ${HOME_SCRIPT_EXIT.noNode}; fi`,
    ),
    // Written whole or not at all (a temporary file, then a rename).
    RAISE_MARK,
  );
  if (input.fence.kind === "take") {
    lines.push(`printf '%s' ${quote(input.fence.generation)} > "$m.tmp"; mv -f "$m.tmp" "$m"`);
  }

  // 6–7. Inside the home, as its owner. Its payloads arrive on its stdin (a here-document of the
  //      root half's), one base64 line per write, read before anything else.
  const inner: string[] = ["set -eu", "umask 077", `home=${quote(home)}`];
  inner.push(...payloads.map(readPayload), "exec </dev/null");
  const merges = [...input.writes, ...removes].some(isMergedLogin);
  if (merges) {
    inner.push(`m=${quote(MERGED_LOGIN_PROGRAM)}`, `[ "$uid" = 0 ] && rt=1 || rt=0`);
  }
  inner.push(
    `if [ -n "$seed" ] && [ -d ${quote(skel)} ]; then cp -a ${quote(skel)}/. "$home"/; chmod 700 "$home"; fi`,
  );
  const clearsKeys = input.fence.kind === "take" || isRelease(input.fence);
  const touchesKeys = clearsKeys || keys.length > 0 || keyRemoves.length > 0;
  const directories = new Set<string>();
  // A merged login is followed through its links and checked where it really is (the program).
  for (const directory of [...input.writes, ...removes]
    .filter((p) => !isMergedLogin(p))
    .flatMap((provider) => parentsOf(HOME_CREDENTIAL_FILES[provider]))) {
    directories.add(directory);
  }
  for (const directory of [...directories].toSorted()) {
    inner.push(
      `d="$home/${directory}"; if [ -L "$d" ] && [ "$uid" != 0 ]; then t=$(readlink -f "$d" || true); case "$t" in "$home"/*) [ -d "$t" ] || exit ${HOME_SCRIPT_EXIT.linkOnTheWay} ;; *) exit ${HOME_SCRIPT_EXIT.linkOnTheWay} ;; esac; fi`,
    );
  }
  // The key directory is reached through no link at all, in any home, checked before anything is
  // made or removed in it: a key never lands in a linked dotfiles checkout or in saved state, and a
  // removal never reaches through a link.
  const keyParent = parentsOf(`${CLAUDE_KEY_DIR}/`);
  if (touchesKeys) {
    inner.push(
      "kl=0",
      ...keyParent.map(
        (directory) =>
          `if [ -L "$home/${directory}" ] || { [ -e "$home/${directory}" ] && [ ! -d "$home/${directory}" ]; }; then kl=1; fi`,
      ),
    );
  }
  if (keys.length > 0) inner.push(`[ "$kl" = 0 ] || exit ${HOME_SCRIPT_EXIT.claudeKeyUnusable}`);
  if (clearsKeys) inner.push(`if [ "$kl" = 0 ]; then rm -rf "$home/${CLAUDE_KEY_DIR}"; fi`);
  for (const directory of new Set(
    input.writes.flatMap((provider) => parentsOf(HOME_CREDENTIAL_FILES[provider])),
  )) {
    inner.push(
      `if [ ! -e "$home/${directory}" ] && [ ! -L "$home/${directory}" ]; then mkdir -m 700 "$home/${directory}"; fi`,
    );
  }
  if (keys.length > 0) {
    for (const directory of keyParent) {
      inner.push(`if [ ! -e "$home/${directory}" ]; then mkdir -m 700 "$home/${directory}"; fi`);
    }
    inner.push(`chmod 700 "$home/${CLAUDE_KEY_DIR}"`);
  }
  // Every whole-file login is opened (made if missing, never truncated yet) and checked through its
  // descriptor before any of them is written: a regular file with one link, so an in-place write
  // never lands in a file that has another name (in saved state, or someone else's). A link at the
  // file's name is removed first, never followed. A refusal removes the files this check made, so
  // a refused write leaves no empty login file behind.
  const files = input.writes.flatMap((provider, index) => {
    return isMergedLogin(provider)
      ? []
      : [{ path: HOME_CREDENTIAL_FILES[provider], exit: FILE_EXITS[provider], index }];
  });
  if (files.length > 0 || keys.length > 0) {
    inner.push(`made=`, `refuse() { for f in $made; do rm -f "$f"; done; exit "$1"; }`);
  }
  files.forEach(({ path, exit }, slot) => {
    const fd = FIRST_LOGIN_FD + slot;
    inner.push(
      `f="$home/${path}"`,
      `if [ -L "$f" ]; then rm -f "$f"; fi`,
      `if [ ! -e "$f" ]; then made="$made $f"; fi`,
      `command exec ${fd}<>"$f" || refuse ${exit}`,
      `[ -f "/proc/$$/fd/${fd}" ] && [ "$(stat -L -c %h "/proc/$$/fd/${fd}")" = 1 ] || refuse ${exit}`,
    );
  });
  for (const { id } of keys) {
    inner.push(
      `if [ -d "$home/${CLAUDE_KEY_DIR}/${id}" ] && [ ! -L "$home/${CLAUDE_KEY_DIR}/${id}" ]; then refuse ${HOME_SCRIPT_EXIT.claudeKeyUnusable}; fi`,
    );
  }
  // Then written, before any merge: a pi or opencode file refused below never keeps the
  // whole-file logins of the same write (a Codex refresh's copy) from landing. In place, through
  // the descriptor checked above, as a launch writes it: a temporary file beside it could be saved
  // by a capture where the directory is linked into the saved harness home (the shared layout).
  files.forEach(({ index }, slot) => {
    const fd = FIRST_LOGIN_FD + slot;
    inner.push(
      `base64 -d <<SEALANT_LOGIN >"/proc/$$/fd/${fd}"`,
      `$p${index}`,
      "SEALANT_LOGIN",
      `chmod 600 "/proc/$$/fd/${fd}"`,
      `exec ${fd}>&-`,
    );
  });
  // A key is written beside its name and renamed over it, in its own directory, which no link
  // reaches: a reader never sees a part of it, and the name never keeps another link. A kept key
  // is written only where its file is missing: a running Claude may be reading it.
  for (const { id, index, restore } of keys) {
    inner.push(
      `f="$home/${CLAUDE_KEY_DIR}/${id}"; t="$home/${CLAUDE_KEY_DIR}/.${id}.tmp"`,
      `${restore ? 'if [ -L "$f" ] || [ ! -e "$f" ]; then ' : ""}rm -f "$t"; made="$made $t"`,
      `(set -C; base64 -d >"$t") <<SEALANT_LOGIN || refuse ${HOME_SCRIPT_EXIT.claudeKeyUnusable}`,
      `$p${index}`,
      "SEALANT_LOGIN",
      `chmod 600 "$t"; mv -f "$t" "$f"${restore ? "; fi" : ""}`,
    );
  }
  inner.push(KEPT_LOGINS_EXIT.shellInit);
  input.writes.forEach((provider, index) => {
    if (!isMergedLogin(provider)) return;
    const exits = MERGED_EXITS[provider];
    inner.push(
      `c=0; root="$rt" ${node} -e "$m" "$home/${HOME_CREDENTIAL_FILES[provider]}" ${HOME_MERGED_LOGINS[provider]} "$home" put <<SEALANT_LOGIN || c=$?`,
      `$p${index}`,
      "SEALANT_LOGIN",
      `case "$c" in 0) ;; ${String(MERGED_LOGIN_PROGRAM_EXIT.personalLoginKept)}) ${KEPT_LOGINS_EXIT.shellKeep(provider)} ;; ${String(MERGED_LOGIN_PROGRAM_EXIT.outside)}) exit ${String(exits.outside)} ;; *) exit ${String(exits.unusable)} ;; esac`,
    );
  });
  for (const provider of removes) {
    inner.push(
      isMergedLogin(provider)
        ? // Without node there is no such file (the root half refused otherwise).
          `if [ "$hn" = 1 ]; then root="$rt" ${node} -e "$m" "$home/${HOME_CREDENTIAL_FILES[provider]}" ${HOME_MERGED_LOGINS[provider]} "$home" scrub || exit ${String(MERGED_EXITS[provider].unusable)}; fi`
        : `rm -f "$home/${HOME_CREDENTIAL_FILES[provider]}"`,
    );
  }
  for (const id of keyRemoves) {
    inner.push(`if [ "$kl" = 0 ]; then rm -f "$home/${CLAUDE_KEY_DIR}/${id}"; fi`);
  }
  inner.push(KEPT_LOGINS_EXIT.shellExit);

  // The owner's half starts from a clean environment: only a fixed PATH and its flags, never the
  // exec's (a token, the secret env), which the person could read through /proc, and never a
  // payload. Its payloads go on its stdin, as a here-document: the shell writes it into a pipe, and
  // no process is started with it in its argv or environment. bash before 5.1, or with a document
  // larger than a pipe, writes a 0600 temporary file in `$TMPDIR` instead and unlinks it at once:
  // root's is in the state directory (root's only, outside every home and capture root), never
  // where the workspace's environment points `TMPDIR`, and the owner's half's is in the home.
  const environment = [
    `PATH=${ownerPath}`,
    `TMPDIR="$home"`,
    `seed="$seed"`,
    `uid="$uid"`,
    `hn="$hn"`,
  ].join(" ");
  lines.push(
    `inner=${quote(inner.join("\n").replaceAll("'", "'\\''"))}`,
    // Root's own home is root's to write; anyone else's is written as them. As root the person
    // gets no supplementary group; a caller that is not root keeps its own (tests).
    // The environment is cleared while still root: no process of the person's ever holds it.
    `own() { if [ "$uid" = 0 ]; then env -i ${environment} sh -c "$inner"; else env -i ${environment} setpriv --reuid="$uid" --regid="$gid" "$g" sh -c "$inner"; fi; }`,
  );
  lines.push(`TMPDIR="$st"`);
  if (payloads.length === 0) {
    lines.push("own </dev/null");
  } else {
    lines.push("own <<SEALANT_LOGINS", ...payloads.map((index) => `$p${index}`), "SEALANT_LOGINS");
  }
  if (isRelease(input.fence)) {
    lines.push(`rm -f "$m"`);
  }
  return lines.join("\n");
};

/** The providers whose login is a whole file of its own. */
type WholeFileProvider = "claude" | "codex" | "github" | "antigravity";
export type HomeFileCredentialProvider = HomeCredentialProvider;
const HOME_FILE_PROVIDERS: readonly WholeFileProvider[] = [
  "claude",
  "codex",
  "github",
  "antigravity",
];

/** Which provider's login file a path relative to a home is, including merged logins. */
export const homeCredentialProviderOf = (
  relative: string,
): HomeFileCredentialProvider | undefined =>
  [...HOME_FILE_PROVIDERS, ...MERGED_LOGIN_PROVIDERS].find(
    (provider) => HOME_CREDENTIAL_FILES[provider] === relative,
  );

/**
 * How a script run ended, as its own channel reported it: its exit code, or `undefined` when it
 * ended without one (a signal, named in `signal`, or sealantd ending it, saying why in `error`).
 */
export interface HomeScriptExit {
  readonly exitCode: number | undefined;
  readonly signal?: number | undefined;
  readonly error?: string | undefined;
}

/** A script run's end and what it wrote to stdout and stderr (the tail, at most 64 KiB). */
export interface HomeScriptResult extends HomeScriptExit {
  readonly output: string;
}

/**
 * How a script's end reads in a message: the exit code it answered with, or, without one, how it
 * ended, never as if it failed with a code.
 */
export const homeScriptEnded = (exit: HomeScriptExit): string =>
  exit.exitCode !== undefined
    ? `exited with ${exit.exitCode}`
    : exit.signal !== undefined
      ? `was ended by signal ${exit.signal} before it finished, so whether it wrote is unknown`
      : `ended without an exit code${exit.error === undefined ? "" : ` (sealantd: ${exit.error})`}, so whether it wrote is unknown`;

/**
 * Runs one home script in a workspace (the API's put and release, and the refresh push), in the
 * caller's fiber: interrupting it (a timeout) closes the control session, so a script that has not
 * been handed its stdin yet never runs, and one already running is fenced by the home's marker.
 */
export interface HomeCredentialChannel {
  readonly run: (
    target: SealantTarget,
    script: string,
    stdin: string,
  ) => Effect.Effect<HomeScriptExit, SealantError, SealantRuntime>;
}

/** What running a home script needs of a control session. */
export type HomeScriptSession = Pick<SealantSession, "execAttached" | "writeStdin" | "closeStdin">;

/** The most of a script's output a run keeps: its tail, which holds its status and its errors. */
const HOME_SCRIPT_OUTPUT_TAIL_BYTES = 64 * 1024;

/**
 * Runs one home script in a session: the script is the exec's only argument, and the payloads are
 * written to its stdin. The exec names no session, so sealantd runs it as a plain process, whose
 * stdin it neither records nor publishes (only a session's input is recorded, redacted). It is an
 * attached exec: its output and its exit come back over a channel of its own, which sealantd never
 * drops, never from the connection's events, which a lagging connection loses.
 */
export const runHomeScriptInSession = (
  session: HomeScriptSession,
  script: string,
  stdin: string,
): Effect.Effect<HomeScriptResult, SealantError> =>
  Effect.gen(function* () {
    const accepted = yield* session.execAttached({
      executable: "sh",
      args: ["-c", script],
      stdin: true,
    });
    // A script that refuses exits before it reads stdin, and one that has read every payload can
    // exit before the close arrives (a control connection through a hosted proxy is slow enough).
    // The daemon then answers the write or the close with "process not found". That is not the
    // script's failure: its exit code below is the answer. Any other refusal is of a script that
    // may still be waiting on stdin, so it fails here and not as a wait for an exit.
    const feed = Effect.gen(function* () {
      if (stdin.length > 0) {
        yield* session.writeStdin(accepted.processId, Buffer.from(stdin, "utf8"));
      }
      yield* session.closeStdin(accepted.processId);
    });
    yield* feed.pipe(
      Effect.catchIf(
        (error) => error instanceof SealantControlError && error.code === PROCESS_NOT_FOUND,
        () => Effect.void,
      ),
    );
    // The channel holds what the script wrote until it is read, and then ends with its exit.
    let output = Buffer.alloc(0);
    yield* accepted.output.pipe(
      Stream.runForEach((chunk) =>
        Effect.sync(() => {
          const joined = Buffer.concat([output, chunk]);
          output = joined.subarray(Math.max(0, joined.byteLength - HOME_SCRIPT_OUTPUT_TAIL_BYTES));
        }),
      ),
    );
    const exit = yield* accepted.exit;
    return {
      exitCode: exit.exitCode,
      signal: exit.signal,
      error: exit.error,
      output: output.toString("utf8"),
    } satisfies HomeScriptResult;
  });

/**
 * The live channel, over the caller's `SealantRuntime`: one attached exec over the executor's
 * control connection, payloads on stdin. The connection reads no events (the run waits on none),
 * so sealantd sends it none.
 */
export const liveHomeCredentialChannel: HomeCredentialChannel = {
  run: (target, script, stdin) =>
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* SealantRuntime;
        const session = yield* runtime.connect(target, { muteEvents: true });
        const { exitCode, signal, error } = yield* runHomeScriptInSession(session, script, stdin);
        return { exitCode, signal, error } satisfies HomeScriptExit;
      }),
    ),
};

/**
 * The provider whose login file a refusal is about (`82` to `88`: the file is unusable, has another
 * hard link, or really is outside the home; `89`: a Claude key's directory or name is unusable), or
 * `undefined` for any other exit. A caller can leave that provider out and write the rest (a
 * partial put, a refresh push).
 */
export const homeLoginOfRefusal = (
  exitCode: number | undefined,
): HomeCredentialProvider | undefined => {
  switch (exitCode) {
    case HOME_SCRIPT_EXIT.piLoginUnusable:
    case HOME_SCRIPT_EXIT.piLoginOutside:
      return "pi";
    case HOME_SCRIPT_EXIT.opencodeLoginUnusable:
    case HOME_SCRIPT_EXIT.opencodeLoginOutside:
      return "opencode";
    case HOME_SCRIPT_EXIT.claudeLoginUnusable:
      return "claude";
    case HOME_SCRIPT_EXIT.codexLoginUnusable:
      return "codex";
    case HOME_SCRIPT_EXIT.githubLoginUnusable:
      return "github";
    case HOME_SCRIPT_EXIT.antigravityLoginUnusable:
      return "antigravity";
    case HOME_SCRIPT_EXIT.claudeKeyUnusable:
      return "claude";
    default:
      return undefined;
  }
};

/** A refusal the script answered with, in words, or `undefined` for success or another failure. */
export const homeScriptRefusal = (
  home: string,
  exitCode: number | undefined,
): string | undefined => {
  switch (exitCode) {
    case HOME_SCRIPT_EXIT.linkOnTheWay:
      return `A component of ${home} is a symbolic link, or one of its login directories links outside it; sealant writes logins only into a home reached without one, and keeps them inside it.`;
    case HOME_SCRIPT_EXIT.noNode:
      return `The workspace's image has no node on its system PATH, which writing or removing pi's and opencode's logins in ${home} needs; nothing was changed, and a release leaves the home held.`;
    case HOME_SCRIPT_EXIT.piLoginUnusable:
    case HOME_SCRIPT_EXIT.opencodeLoginUnusable: {
      const file =
        exitCode === HOME_SCRIPT_EXIT.piLoginUnusable
          ? HOME_CREDENTIAL_FILES.pi
          : HOME_CREDENTIAL_FILES.opencode;
      return `${home}/${file} could not be written as its owner: it is not a regular file they can write (a directory there, for one), or node failed.`;
    }
    case HOME_SCRIPT_EXIT.piLoginOutside:
    case HOME_SCRIPT_EXIT.opencodeLoginOutside: {
      const file =
        exitCode === HOME_SCRIPT_EXIT.piLoginOutside
          ? HOME_CREDENTIAL_FILES.pi
          : HOME_CREDENTIAL_FILES.opencode;
      return `${home}/${file} really is outside ${home}, under /workspace, or has another hard link; sealant writes a login only where it stays in the home, never into saved state.`;
    }
    case HOME_SCRIPT_EXIT.claudeLoginUnusable:
    case HOME_SCRIPT_EXIT.codexLoginUnusable:
    case HOME_SCRIPT_EXIT.githubLoginUnusable:
    case HOME_SCRIPT_EXIT.antigravityLoginUnusable: {
      const file =
        exitCode === HOME_SCRIPT_EXIT.claudeLoginUnusable
          ? HOME_CREDENTIAL_FILES.claude
          : exitCode === HOME_SCRIPT_EXIT.codexLoginUnusable
            ? HOME_CREDENTIAL_FILES.codex
            : exitCode === HOME_SCRIPT_EXIT.antigravityLoginUnusable
              ? HOME_CREDENTIAL_FILES.antigravity
              : HOME_CREDENTIAL_FILES.github;
      return `${home}/${file} is not a regular file its owner can write, or has another hard link (a name elsewhere, which could be saved state); sealant writes a login only into a file of its own, and wrote none.`;
    }
    case HOME_SCRIPT_EXIT.claudeKeyUnusable:
      return `${home}/${CLAUDE_KEY_DIR} is reached through a symbolic link or is not a directory, or a key's name there is a directory; sealant writes a Claude key only into a directory of its own in the home, reached without a link, and wrote none.`;
    case HOME_SCRIPT_EXIT.missing:
      return `${home} does not exist in the workspace, or is not a directory. Make the home (its user) first.`;
    case HOME_SCRIPT_EXIT.fenced:
      return `${home} carries another hold's marker: it was released or taken since this write was issued, or an earlier write landed there. Release it first.`;
    case HOME_SCRIPT_EXIT.busy:
      return `Another write into ${home} held it for too long; try again.`;
    case HOME_SCRIPT_EXIT.untrusted:
      return `${home} is not a home sealant writes into: it belongs to root and is not /root, or its parent is one its owner could rename it in.`;
    case HOME_SCRIPT_EXIT.cannotDrop:
      return `The workspace cannot run a process as ${home}'s owner (setpriv was refused).`;
    case HOME_SCRIPT_EXIT.noLock:
      return `The workspace's image has no flock or setpriv (util-linux), which every write into a home needs.`;
    default:
      return undefined;
  }
};
