/**
 * The shell script that writes one connected-account credential file inside a workspace. Shared
 * by every runtime adapter: Docker pipes the base64 payload through one `docker exec -i`; the
 * control-channel adapters write every file of a launch in one command over the authenticated
 * control channel's stdin ({@link buildCredentialFilesWriteCommand}). The payload is
 * NEVER placed in argv, so it cannot land in a process list or in the daemon's `processStarted`
 * record.
 */
import {
  buildHomeCredentialScript,
  HOME_SCRIPT_EXIT,
  HOME_CREDENTIAL_FILES,
  HOME_MERGED_LOGINS,
  MERGED_LOGIN_PROGRAM,
  type HomeScriptExit,
  type HomeScriptResult,
  homeScriptEnded,
} from "./home-credentials.js";
import type { CredentialFileInjection } from "./runtime-adapter.js";

const createAdapterError = (code: string, message: string): Error & { code: string } =>
  Object.assign(new Error(message), { code });

export const buildCredentialFileWriteScript = (
  file: CredentialFileInjection,
  /**
   * For tests: where a home's marker and lock live (default `/run/sealant-homes`), the uid its
   * parent must belong to (default root), and the skeleton a home it makes is seeded from (default
   * `/etc/skel`).
   */
  options: {
    readonly stateDir?: string;
    readonly parentOwnerUid?: number;
    readonly skel?: string;
  } = {},
): string => {
  if (file.home !== undefined) {
    // A launch's own home, every login in one exec: made for its owner, taken with the launch's
    // generation as its marker, every file the owner's (home-credentials.ts).
    return buildHomeCredentialScript({
      home: file.path,
      fence: { kind: "take", generation: file.home.generation },
      // Nothing precedes a launch's take in a fresh executor (or its own earlier delivery).
      token: "0",
      createWithOwner: { uid: file.home.uid, gid: file.home.gid },
      writes: file.home.providers,
      removes: [],
      ...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
      ...(options.parentOwnerUid === undefined ? {} : { parentOwnerUid: options.parentOwnerUid }),
      ...(options.skel === undefined ? {} : { skel: options.skel }),
    });
  }
  if (!/^[A-Za-z0-9_$/.-]+$/.test(file.path)) {
    throw createAdapterError(
      "credential-file-injection-failed",
      `Credential file path '${file.path}' contains characters that are not allowed in an injection path.`,
    );
  }
  if (!/^[0-7]{3,4}$/.test(file.mode)) {
    throw createAdapterError(
      "credential-file-injection-failed",
      `Credential file mode '${file.mode}' is not a valid octal mode.`,
    );
  }

  for (const provider of ["pi", "opencode"] as const) {
    if (file.path === `$HOME/${HOME_CREDENTIAL_FILES[provider]}`) {
      return `umask 077 && mkdir -p "$(dirname "${file.path}")" && root=0 node -e ${singleQuoted(MERGED_LOGIN_PROGRAM)} "${file.path}" ${HOME_MERGED_LOGINS[provider]} "$HOME" put`;
    }
  }
  return `umask 077 && mkdir -p "$(dirname "${file.path}")" && base64 -d > "${file.path}" && chmod ${file.mode} "${file.path}"`;
};

/** The line the one-command write prints after each file: its index and its script's exit code. */
const FILE_STATUS = "sealant-credential-file";
const FILE_STATUS_LINE = new RegExp(`^${FILE_STATUS} (\\d+) (\\d+)$`);

/** How much of a refused file's own output its message quotes: the end, where its error is. */
const REFUSAL_DETAIL_CHARS = 500;

const singleQuoted = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`;

/** A file's content as the lines it travels on stdin (base64 may be wrapped). */
const payloadLines = (contentBase64: string): readonly string[] =>
  contentBase64.replace(/\n$/, "").split("\n");

/**
 * One command that writes every credential file of a launch: the
 * script is the exec's only argument, every file's content goes on its stdin, and no content is
 * ever in an argv or an environment.
 *
 * It reads every file's payload lines first, so nothing is written from a stdin cut short and the
 * stdin write never meets a script that already exited. It then runs each file's own script
 * ({@link buildCredentialFileWriteScript}) in turn, its payload piped in by the shell's `printf`
 * builtin (no process, no here-document file), and after each prints a status line with the file's
 * index and exit code. The first file that fails ends the command with that file's exit code.
 * {@link credentialFilesWriteFailure} reads the outcome back.
 */
export const buildCredentialFilesWriteCommand = (
  files: readonly CredentialFileInjection[],
  options: Parameters<typeof buildCredentialFileWriteScript>[1] = {},
): { readonly script: string; readonly stdin: string } => {
  const reads: string[] = [`s() { printf '\\n${FILE_STATUS} %s %s\\n' "$1" "$2"; }`];
  const runs: string[] = [];
  const stdin: string[] = [];
  files.forEach((file, index) => {
    const payload = payloadLines(file.contentBase64);
    const names = payload.map((_, line) => `a${index}_${line}`);
    stdin.push(...payload);
    for (const name of names) {
      reads.push(
        `unset ${name}; IFS= read -r ${name} || [ -n "$${name}" ] || { s ${index} ${HOME_SCRIPT_EXIT.shortPayload}; exit ${HOME_SCRIPT_EXIT.shortPayload}; }`,
      );
    }
    reads.push(`w${index}=${singleQuoted(buildCredentialFileWriteScript(file, options))}`);
    runs.push(
      `c=0; printf '%s\\n' ${names.map((name) => `"$${name}"`).join(" ")} | sh -c "$w${index}" || c=$?; s ${index} "$c"; [ "$c" = 0 ] || exit "$c"`,
    );
  });
  return {
    script: [...reads, ...runs].join("\n"),
    stdin: stdin.map((line) => `${line}\n`).join(""),
  };
};

/**
 * Why a {@link buildCredentialFilesWriteCommand} run failed, naming the file, or `undefined` when
 * every file was written (the command exits 0 only then). A file that refused is named with its
 * exit code and the end of its own output (its stderr: a write's errors name paths, never
 * content). A command that ended otherwise (a signal, sealantd ending it) names the first file it
 * did not confirm.
 */
export const credentialFilesWriteFailure = (
  files: readonly CredentialFileInjection[],
  run: HomeScriptResult,
): string | undefined => {
  if (run.exitCode === 0) return undefined;
  let confirmed = 0;
  let since: string[] = [];
  for (const line of run.output.split("\n")) {
    const status = FILE_STATUS_LINE.exec(line);
    if (status === null) {
      since.push(line);
      continue;
    }
    const code = Number(status[2]);
    if (code !== 0) return refusal(files[Number(status[1])]?.path, { exitCode: code }, since);
    confirmed += 1;
    since = [];
  }
  return refusal((files[confirmed] ?? files.at(-1))?.path, run, since);
};

const refusal = (
  path: string | undefined,
  exit: HomeScriptExit,
  output: readonly string[],
): string => {
  const detail = output.join("\n").trim().slice(-REFUSAL_DETAIL_CHARS);
  return `Writing credential file '${path ?? ""}' ${homeScriptEnded(exit)}${detail === "" ? "." : `: ${detail}`}`;
};
