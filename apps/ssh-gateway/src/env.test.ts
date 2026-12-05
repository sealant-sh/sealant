import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sshGatewayEnvConfig } from "@sealant/validators/env";
import { Config, ConfigProvider, Effect, Exit } from "effect";
import { describe, expect, it } from "vitest";

/** The gateway's settings read through `Config` from `env` alone: `process.env` is never read. */
const read = (env: Record<string, string>) =>
  Effect.runSync(Effect.exit(sshGatewayEnvConfig.parse(ConfigProvider.fromEnv({ env }))));

const settings = (env: Record<string, string>) => {
  const exit = read(env);
  if (Exit.isFailure(exit)) throw new Error(`expected settings, got ${String(exit.cause)}`);
  return exit.value;
};

const withKeyDirectory = (test: (directory: string) => void) => {
  const directory = mkdtempSync(join(tmpdir(), "sealant-ssh-gateway-keys-"));
  try {
    test(directory);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
};

describe("the SSH gateway's settings", () => {
  it("hydrates key files into memory", () => {
    withKeyDirectory((directory) => {
      const hostKeyPath = join(directory, "ssh_gateway_host_key");
      const allowedKeysPath = join(directory, "authorized_keys");
      writeFileSync(hostKeyPath, "host-key\n", "utf8");
      writeFileSync(allowedKeysPath, "allowed-key\n", "utf8");

      const env = settings({
        WORKSPACE_SSH_GATEWAY_TOKEN: "token",
        SSH_GATEWAY_HOST_KEY_PATH: hostKeyPath,
        SSH_GATEWAY_ALLOWED_KEYS_FILE: allowedKeysPath,
      });

      expect(env.SSH_GATEWAY_HOST_KEY_PATH).toBe(hostKeyPath);
      expect(env.SSH_GATEWAY_ALLOWED_KEYS_FILE).toBe(allowedKeysPath);
      expect(env.SSH_GATEWAY_HOST_KEY).toBe("host-key\n");
      expect(env.SSH_GATEWAY_ALLOWED_KEYS).toBe("allowed-key\n");
    });
  });

  it("tolerates a missing allowlist file (API key lookup is the primary path)", () => {
    withKeyDirectory((directory) => {
      const hostKeyPath = join(directory, "ssh_gateway_host_key");
      writeFileSync(hostKeyPath, "host-key\n", "utf8");

      const env = settings({
        WORKSPACE_SSH_GATEWAY_TOKEN: "token",
        SSH_GATEWAY_HOST_KEY_PATH: hostKeyPath,
        SSH_GATEWAY_ALLOWED_KEYS_FILE: join(directory, "does_not_exist"),
      });

      expect(env.SSH_GATEWAY_ALLOWED_KEYS).toBe("");
    });
  });

  it("accepts the sandbox-era names a pre-rename compose still passes", () => {
    withKeyDirectory((directory) => {
      const hostKeyPath = join(directory, "ssh_gateway_host_key");
      writeFileSync(hostKeyPath, "host-key\n", "utf8");

      const env = settings({
        SANDBOX_SSH_GATEWAY_TOKEN: "legacy-token",
        SSH_GATEWAY_SANDBOX_USERNAME_PREFIX: "sbx",
        SSH_GATEWAY_HOST_KEY_PATH: hostKeyPath,
        SSH_GATEWAY_ALLOWED_KEYS_FILE: join(directory, "does_not_exist"),
      });

      expect(env.WORKSPACE_SSH_GATEWAY_TOKEN).toBe("legacy-token");
      expect(env.SSH_GATEWAY_WORKSPACE_USERNAME_PREFIX).toBe("sbx");
    });
  });

  it("prefers the workspace-era name when both are set", () => {
    withKeyDirectory((directory) => {
      const hostKeyPath = join(directory, "ssh_gateway_host_key");
      writeFileSync(hostKeyPath, "host-key\n", "utf8");

      const env = settings({
        SANDBOX_SSH_GATEWAY_TOKEN: "legacy-token",
        WORKSPACE_SSH_GATEWAY_TOKEN: "current-token",
        SSH_GATEWAY_HOST_KEY_PATH: hostKeyPath,
        SSH_GATEWAY_ALLOWED_KEYS_FILE: join(directory, "does_not_exist"),
      });

      expect(env.WORKSPACE_SSH_GATEWAY_TOKEN).toBe("current-token");
    });
  });

  it("refuses to start without the host key file or the gateway token, as a ConfigError", () => {
    withKeyDirectory((directory) => {
      const hostKeyPath = join(directory, "ssh_gateway_host_key");
      writeFileSync(hostKeyPath, "host-key\n", "utf8");
      for (const env of [
        {
          WORKSPACE_SSH_GATEWAY_TOKEN: "token",
          SSH_GATEWAY_HOST_KEY_PATH: join(directory, "does_not_exist"),
        },
        { SSH_GATEWAY_HOST_KEY_PATH: hostKeyPath },
      ]) {
        const exit = read(env);
        expect(Exit.isFailure(exit)).toBe(true);
        const reason = Exit.isFailure(exit) ? exit.cause.reasons[0] : undefined;
        expect(reason !== undefined && "error" in reason ? reason.error : undefined).toBeInstanceOf(
          Config.ConfigError,
        );
      }
    });
  });
});
