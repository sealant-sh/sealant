import {
  accessSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makePrivateDir } from "./private-dir.js";

/*
Claude session-credential freshness + control-plane config dirs (design doc §2 claude / §6).

Freshness: the official Claude Code CLI rotates a session's access token and rewrites
.credentials.json wherever it runs — inside a workspace ($HOME/.claude/.credentials.json) or
against a control-plane-provisioned CLAUDE_CONFIG_DIR. Every consumer that observes a rotated file
persists it through the same two guards:

- Newest-wins: only a `claudeAiOauth.expiresAt` strictly later than the stored copy's may be
  written back (an equal-or-older copy could clobber a fresher rotation persisted elsewhere).
- Plausibility belt: an observed expiresAt more than 30 days ahead of now is a sentinel (real
  session tokens live hours) and is rejected outright — persisting one would make the
  strictly-greater guard freeze out every real rotation afterward.

Config dirs: when the control plane itself needs the CLI to consume (and refresh) a session file —
inference at point of use, the worker's keep-fresh sweeper — the decrypted file is materialized
into a private per-invocation directory (0700 dir, 0600 file) and the official CLI is pointed at it
via CLAUDE_CONFIG_DIR. The control plane NEVER calls Anthropic's token endpoint; the CLI performs
the refresh, and the mutated file is read back and persisted newest-wins.
*/

// ---------------------------------------------------------------------------
// Freshness guards (shared by workspace sync-backs, inference, and the sweeper)
// ---------------------------------------------------------------------------

/** Upper bound on how far ahead an observed claudeAiOauth.expiresAt may plausibly sit. */
export const MAX_PLAUSIBLE_CLAUDE_EXPIRY_AHEAD_MS = 30 * 24 * 60 * 60 * 1_000;

/**
 * Rejects sentinel expiries (see the plausibility belt above). `now` is injectable for tests.
 */
export const isPlausibleClaudeExpiry = (expiresAt: number, now: number = Date.now()): boolean => {
  return expiresAt <= now + MAX_PLAUSIBLE_CLAUDE_EXPIRY_AHEAD_MS;
};

/**
 * Newest-wins guard on `claudeAiOauth.expiresAt` (epoch millis): persist the observed file only
 * when its expiry is strictly later than the stored one (or the stored copy has none). A missing
 * observed expiry never wins — when in doubt, keep the stored copy.
 */
export const isNewerClaudeCredentials = (input: {
  readonly observedExpiresAt: number | undefined;
  readonly storedExpiresAt: number | undefined;
}): boolean => {
  if (input.observedExpiresAt === undefined) {
    return false;
  }

  if (input.storedExpiresAt === undefined) {
    return true;
  }

  return input.observedExpiresAt > input.storedExpiresAt;
};

/** Read `metadata.expiresAt` defensively — metadata is a free-form Record<string, unknown>. */
export const readStoredClaudeExpiresAt = (
  metadata: Record<string, unknown> | null | undefined,
): number | undefined => {
  const expiresAt = metadata?.expiresAt;

  return typeof expiresAt === "number" && Number.isFinite(expiresAt) ? expiresAt : undefined;
};

// ---------------------------------------------------------------------------
// Control-plane CLAUDE_CONFIG_DIR provisioning
// ---------------------------------------------------------------------------

/** Env var the official CLI honors for relocating its config (and .credentials.json). */
export const CLAUDE_CONFIG_DIR_ENV_KEY = "CLAUDE_CONFIG_DIR";

/** File name the official CLI reads/rewrites inside its config dir. */
export const CLAUDE_CREDENTIALS_FILE_NAME = ".credentials.json";

export interface ProvisionedClaudeConfigDir {
  readonly configDir: string;
  readonly credentialsPath: string;
}

/**
 * Materialize a decrypted session credentials file into a fresh private config dir the official
 * CLI can be pointed at (via {@link CLAUDE_CONFIG_DIR_ENV_KEY}): 0700 directory, 0600 file —
 * the same exposure as the CLI's own `~/.claude`. Callers own the lifetime and MUST remove the
 * dir with {@link removeClaudeConfigDir} when the invocation ends (success or failure).
 */
export const provisionClaudeConfigDir = (input: {
  readonly credentialsJson: string;
  /** Parent for the per-invocation dir; defaults to the OS tmp dir. */
  readonly baseDir?: string;
}): ProvisionedClaudeConfigDir =>
  // mkdtemp creates the directory 0700 already; the explicit mode on the file is the part that
  // matters (writeFileSync defaults to 0666 & umask).
  makePrivateDir("sealant-claude-session-", input.baseDir, (configDir) => {
    const credentialsPath = join(configDir, CLAUDE_CREDENTIALS_FILE_NAME);
    writeFileSync(credentialsPath, input.credentialsJson, { mode: 0o600 });
    return { configDir, credentialsPath };
  });

/**
 * Read the (possibly CLI-rotated) credentials file back out of a provisioned config dir.
 * Returns undefined when the file is missing or unreadable — the caller keeps the stored copy.
 */
export const readClaudeConfigDirCredentials = (configDir: string): string | undefined => {
  try {
    return readFileSync(join(configDir, CLAUDE_CREDENTIALS_FILE_NAME), "utf8");
  } catch {
    return undefined;
  }
};

/** Best-effort removal of a provisioned config dir (secret material must not linger in tmp). */
export const removeClaudeConfigDir = (configDir: string): void => {
  try {
    rmSync(configDir, { recursive: true, force: true });
  } catch {
    // Best-effort: a leaked tmp dir is preferable to failing the invocation that owned it.
  }
};

/** A setup token rides the CLI's environment, so its private config dir holds no login. */
export const provisionClaudeTokenDir = (input: { readonly baseDir?: string } = {}): string =>
  mkdtempSync(join(input.baseDir ?? tmpdir(), "sealant-claude-token-"));

export const CLAUDE_API_KEY_FILE_NAME = "api-key";

export interface ProvisionedClaudeKeyDir {
  readonly configDir: string;
  readonly keyPath: string;
}

export const provisionClaudeKeyDir = (input: {
  readonly apiKey: string;
  readonly baseDir?: string;
}): ProvisionedClaudeKeyDir =>
  makePrivateDir("sealant-claude-key-", input.baseDir, (configDir) => {
    const keyPath = join(configDir, CLAUDE_API_KEY_FILE_NAME);
    writeFileSync(keyPath, input.apiKey, { mode: 0o600 });
    return { configDir, keyPath };
  });

// ---------------------------------------------------------------------------
// Vendored Claude Code CLI resolution (without process.report.getReport())
// ---------------------------------------------------------------------------

const CLAUDE_AGENT_SDK_PACKAGE = "@anthropic-ai/claude-agent-sdk";

let cachedIsMuslLinux: boolean | undefined;

/**
 * Detect musl Linux without calling `process.report.getReport()`. Node's `getReport()` walks every
 * open libuv socket and runs synchronous reverse-DNS `getnameinfo()` lookups on the main thread,
 * freezing an HTTP server for 16s+ per open keep-alive socket when PTR lookups time out.
 */
const isMuslLinux = (): boolean => {
  if (cachedIsMuslLinux !== undefined) {
    return cachedIsMuslLinux;
  }
  if (process.platform !== "linux") {
    cachedIsMuslLinux = false;
    return false;
  }
  try {
    if (existsSync("/etc/alpine-release")) {
      cachedIsMuslLinux = true;
      return true;
    }
    cachedIsMuslLinux = readdirSync("/lib").some((entry) => entry.startsWith("ld-musl-"));
    return cachedIsMuslLinux;
  } catch {
    cachedIsMuslLinux = false;
    return false;
  }
};

/**
 * Candidate vendored binary specifiers matching `@anthropic-ai/claude-agent-sdk`'s platform layout,
 * ordered by preference for the target platform, arch and libc.
 */
export const claudeCodeExecutableSpecifiers = (input?: {
  readonly platform?: NodeJS.Platform;
  readonly arch?: string;
  readonly musl?: boolean;
}): readonly string[] => {
  const platform = input?.platform ?? process.platform;
  const arch = input?.arch ?? process.arch;
  const ext = platform === "win32" ? ".exe" : "";
  const packages =
    platform === "android"
      ? [`${CLAUDE_AGENT_SDK_PACKAGE}-linux-${arch}-android`]
      : platform === "linux"
        ? (input?.musl ?? isMuslLinux())
          ? [
              `${CLAUDE_AGENT_SDK_PACKAGE}-linux-${arch}-musl`,
              `${CLAUDE_AGENT_SDK_PACKAGE}-linux-${arch}`,
            ]
          : [
              `${CLAUDE_AGENT_SDK_PACKAGE}-linux-${arch}`,
              `${CLAUDE_AGENT_SDK_PACKAGE}-linux-${arch}-musl`,
            ]
        : [`${CLAUDE_AGENT_SDK_PACKAGE}-${platform}-${arch}`];
  return packages.map((pkg) => `${pkg}/claude${ext}`);
};

const resolvedClaudeExecutables = new Map<string, string>();

const tryResolveFrom = (
  resolver: NodeJS.Require,
  specifiers: readonly string[],
): string | undefined => {
  for (const specifier of specifiers) {
    try {
      const candidate = resolver.resolve(specifier);
      accessSync(candidate);
      return candidate;
    } catch {
      // Try next candidate or fallback resolver.
    }
  }
  return undefined;
};

/**
 * Resolve the vendored Claude Code native binary once per caller module URL and cache it, avoiding
 * `@anthropic-ai/claude-agent-sdk`'s per-call discovery (which invokes `process.report.getReport()`
 * on Linux and blocks the event loop on open sockets).
 *
 * Checks `fromUrl` directly first (production esbuild bundles where `stage-agent-cli.mjs` places
 * the platform package beside `dist/index.js`), then falls back to resolving through the installed
 * `@anthropic-ai/claude-agent-sdk` package (pnpm workspaces and tests).
 */
export const resolveClaudeCodeExecutable = (
  fromUrl: string,
  options?: {
    readonly platform?: NodeJS.Platform;
    readonly arch?: string;
    readonly musl?: boolean;
  },
): string => {
  const isDefault =
    options?.platform === undefined && options?.arch === undefined && options?.musl === undefined;
  if (isDefault) {
    const cached = resolvedClaudeExecutables.get(fromUrl);
    if (cached !== undefined) {
      return cached;
    }
  }
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const specifiers = claudeCodeExecutableSpecifiers({
    platform,
    arch,
    ...(options?.musl === undefined ? {} : { musl: options.musl }),
  });
  const fromRequire = createRequire(fromUrl);
  const direct = tryResolveFrom(fromRequire, specifiers);
  if (direct !== undefined) {
    if (isDefault) resolvedClaudeExecutables.set(fromUrl, direct);
    return direct;
  }
  try {
    const sdkEntry = fromRequire.resolve(CLAUDE_AGENT_SDK_PACKAGE);
    const viaSdk = tryResolveFrom(createRequire(sdkEntry), specifiers);
    if (viaSdk !== undefined) {
      if (isDefault) resolvedClaudeExecutables.set(fromUrl, viaSdk);
      return viaSdk;
    }
  } catch {
    // Fall through to unified error below.
  }
  throw new Error(
    `Native Claude Code CLI binary for ${platform}-${arch} not found (tried ${specifiers.join(", ")}).`,
  );
};
