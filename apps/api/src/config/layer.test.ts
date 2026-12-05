import { describe, expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Exit, Layer, Runtime } from "effect";

import * as ApiEnvLayer from "./layer.js";
import { revealed } from "./secrets.js";
import { ApiConfigError, ApiEnv } from "./service.js";

const readWith = (env: Record<string, string>) =>
  Effect.exit(
    Effect.gen(function* () {
      return yield* ApiEnv;
    }).pipe(
      Effect.provide(
        ApiEnvLayer.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        ),
      ),
    ),
  );

describe("the API's settings", () => {
  it.effect("are read from the ConfigProvider the layer is built under, defaults included", () =>
    Effect.gen(function* () {
      const read = yield* readWith({
        PORT: "4100",
        SEALANT_SERVICE_KEYS: "a,b",
        SEALANT_REQUIRE_OWNER_SCOPE: "false",
        // An empty variable counts as unset.
        REGISTRY_BASE_URL: "",
      });
      expect(Exit.isSuccess(read)).toBe(true);
      if (!Exit.isSuccess(read)) return;
      expect(read.value).toMatchObject({
        PORT: 4100,
        SEALANT_REQUIRE_OWNER_SCOPE: false,
        SEALANT_BUDGET_OWNER_LAUNCHES_PER_MINUTE: 120,
      });
      // The secrets are held redacted: a log of the settings prints none of them.
      expect(revealed(read.value.SEALANT_SERVICE_KEYS)).toBe("a,b");
      expect(revealed(read.value.DATABASE_URL)).toBe(
        "postgresql://sealant:sealant@127.0.0.1:5433/sealant_control_plane",
      );
      expect(JSON.stringify(read.value)).not.toContain("a,b");
      expect(read.value.REGISTRY_BASE_URL).toBeUndefined();
    }),
  );

  it.effect("take a sandbox-era name where its workspace-era name is unset", () =>
    Effect.gen(function* () {
      const read = yield* readWith({ SANDBOX_SSH_GATEWAY_TOKEN: "legacy-token" });
      expect(Exit.isSuccess(read) && revealed(read.value.WORKSPACE_SSH_GATEWAY_TOKEN)).toBe(
        "legacy-token",
      );
    }),
  );

  it.effect(
    "fail the build with a typed ApiConfigError naming a refused setting, which exits 78",
    () =>
      Effect.gen(function* () {
        for (const env of [
          { PORT: "not-a-port" },
          { SEALANT_CREDENTIALS_KEY: "too-short" },
          { REGISTRY_BASE_URL: "http://registry.example:5000" },
        ]) {
          const read = yield* readWith(env);
          expect(Exit.isFailure(read)).toBe(true);
          const reason = Exit.isFailure(read) ? read.cause.reasons[0] : undefined;
          const failure = reason !== undefined && "error" in reason ? reason.error : undefined;
          expect(failure).toBeInstanceOf(ApiConfigError);
          expect(Runtime.getErrorExitCode(failure)).toBe(78);
          expect(String(failure)).toContain(
            Object.keys(env)[0] === "REGISTRY_BASE_URL"
              ? "REGISTRY_PUSH_REGISTRY"
              : Object.keys(env)[0],
          );
        }
      }),
  );
});
