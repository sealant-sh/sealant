import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";

import { describe, expect, it } from "@effect/vitest";

import {
  claudeCodeExecutableSpecifiers,
  isNewerClaudeCredentials,
  isPlausibleClaudeExpiry,
  MAX_PLAUSIBLE_CLAUDE_EXPIRY_AHEAD_MS,
  provisionClaudeConfigDir,
  provisionClaudeKeyDir,
  provisionClaudeTokenDir,
  readClaudeConfigDirCredentials,
  readStoredClaudeExpiresAt,
  removeClaudeConfigDir,
  resolveClaudeCodeExecutable,
} from "./claude-session.js";

describe("isNewerClaudeCredentials", () => {
  it("never persists when the observed file has no expiresAt", () => {
    expect(
      isNewerClaudeCredentials({ observedExpiresAt: undefined, storedExpiresAt: undefined }),
    ).toBe(false);
    expect(isNewerClaudeCredentials({ observedExpiresAt: undefined, storedExpiresAt: 100 })).toBe(
      false,
    );
  });

  it("persists a first-ever expiry", () => {
    expect(isNewerClaudeCredentials({ observedExpiresAt: 100, storedExpiresAt: undefined })).toBe(
      true,
    );
  });

  it("persists only strictly newer expiries (rotated-session safety)", () => {
    expect(isNewerClaudeCredentials({ observedExpiresAt: 200, storedExpiresAt: 100 })).toBe(true);
    // Equal must NOT write.
    expect(isNewerClaudeCredentials({ observedExpiresAt: 100, storedExpiresAt: 100 })).toBe(false);
    // Older must NOT write.
    expect(isNewerClaudeCredentials({ observedExpiresAt: 50, storedExpiresAt: 100 })).toBe(false);
  });
});

describe("isPlausibleClaudeExpiry", () => {
  const now = Date.parse("2026-08-01T00:00:00.000Z");

  it("accepts past and near-future expiries (real sessions live hours)", () => {
    expect(isPlausibleClaudeExpiry(now - 60_000, now)).toBe(true);
    expect(isPlausibleClaudeExpiry(now + 8 * 60 * 60 * 1_000, now)).toBe(true);
    expect(isPlausibleClaudeExpiry(now + MAX_PLAUSIBLE_CLAUDE_EXPIRY_AHEAD_MS, now)).toBe(true);
  });

  it("rejects sentinel expiries more than 30 days ahead", () => {
    expect(isPlausibleClaudeExpiry(now + MAX_PLAUSIBLE_CLAUDE_EXPIRY_AHEAD_MS + 1, now)).toBe(
      false,
    );
    // The concrete poisoning case: a harness-seeded file stamped with a far-future sentinel.
    expect(isPlausibleClaudeExpiry(9_999_999_999_999, now)).toBe(false);
  });
});

describe("readStoredClaudeExpiresAt", () => {
  it("reads a numeric expiresAt and rejects everything else", () => {
    expect(readStoredClaudeExpiresAt({ expiresAt: 123 })).toBe(123);
    expect(readStoredClaudeExpiresAt({ expiresAt: "123" })).toBeUndefined();
    expect(readStoredClaudeExpiresAt({ expiresAt: Number.NaN })).toBeUndefined();
    expect(readStoredClaudeExpiresAt({})).toBeUndefined();
    expect(readStoredClaudeExpiresAt(null)).toBeUndefined();
  });
});

describe("claude config dir provisioning", () => {
  const credentialsJson = JSON.stringify({
    claudeAiOauth: { accessToken: "sk-ant-oat01-test", expiresAt: 1_750_000_000_000 },
  });

  it("materializes a private dir (0700) with a private file (0600) and reads it back", () => {
    const provisioned = provisionClaudeConfigDir({ credentialsJson });
    try {
      expect(provisioned.configDir.startsWith(tmpdir())).toBe(true);
      expect(statSync(provisioned.configDir).mode & 0o777).toBe(0o700);
      expect(statSync(provisioned.credentialsPath).mode & 0o777).toBe(0o600);
      expect(readClaudeConfigDirCredentials(provisioned.configDir)).toBe(credentialsJson);
    } finally {
      removeClaudeConfigDir(provisioned.configDir);
    }
  });

  it("returns undefined for a missing file and removal is idempotent", () => {
    const provisioned = provisionClaudeConfigDir({ credentialsJson });
    removeClaudeConfigDir(provisioned.configDir);
    expect(readClaudeConfigDirCredentials(provisioned.configDir)).toBeUndefined();
    // Removing an already-removed dir must not throw.
    removeClaudeConfigDir(provisioned.configDir);
  });
});

describe("provisionClaudeKeyDir", () => {
  it("holds the key in a private file (0600) in a private dir (0700), and is removed whole", () => {
    const apiKey = "sk-ant-api03-FAKEkeyfortheprovisiontest000000000000a1b2";
    const provisioned = provisionClaudeKeyDir({ apiKey });
    expect(statSync(provisioned.configDir).mode & 0o777).toBe(0o700);
    expect(statSync(provisioned.keyPath).mode & 0o777).toBe(0o600);
    expect(readFileSync(provisioned.keyPath, "utf8")).toBe(apiKey);
    removeClaudeConfigDir(provisioned.configDir);
    expect(existsSync(provisioned.configDir)).toBe(false);
  });
});

describe("provisionClaudeTokenDir", () => {
  it("is a private dir (0700) that holds nothing", () => {
    const configDir = provisionClaudeTokenDir();
    expect(statSync(configDir).mode & 0o777).toBe(0o700);
    expect(readdirSync(configDir)).toEqual([]);
    removeClaudeConfigDir(configDir);
    expect(existsSync(configDir)).toBe(false);
  });
});

describe("claudeCodeExecutableSpecifiers", () => {
  it("orders glibc before musl on glibc linux and musl first on musl linux", () => {
    expect(
      claudeCodeExecutableSpecifiers({ platform: "linux", arch: "arm64", musl: false }),
    ).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-arm64/claude",
      "@anthropic-ai/claude-agent-sdk-linux-arm64-musl/claude",
    ]);
    expect(claudeCodeExecutableSpecifiers({ platform: "linux", arch: "x64", musl: true })).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude",
      "@anthropic-ai/claude-agent-sdk-linux-x64/claude",
    ]);
  });

  it("matches darwin, win32 and android binary paths", () => {
    expect(claudeCodeExecutableSpecifiers({ platform: "darwin", arch: "arm64" })).toEqual([
      "@anthropic-ai/claude-agent-sdk-darwin-arm64/claude",
    ]);
    expect(claudeCodeExecutableSpecifiers({ platform: "win32", arch: "x64" })).toEqual([
      "@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe",
    ]);
    expect(claudeCodeExecutableSpecifiers({ platform: "android", arch: "arm64" })).toEqual([
      "@anthropic-ai/claude-agent-sdk-linux-arm64-android/claude",
    ]);
  });
});

describe("resolveClaudeCodeExecutable", () => {
  it("throws a descriptive error when no binary exists for the target platform", () => {
    expect(() =>
      resolveClaudeCodeExecutable(import.meta.url, { platform: "freebsd", arch: "mips" }),
    ).toThrow(/Native Claude Code CLI binary for freebsd-mips not found/);
  });
});
