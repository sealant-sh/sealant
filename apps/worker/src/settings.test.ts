import { describe, expect, it } from "@effect/vitest";
import { observedMain } from "@sealant/observability";
import { ConfigProvider, Effect, Exit, Layer, Runtime } from "effect";

import * as SettingsLayer from "./settings/layer.js";
import { WorkerConfigError, WorkerSettings } from "./settings/service.js";

const settingsFrom = (env: Record<string, string>) =>
  Effect.exit(
    Effect.gen(function* () {
      return yield* WorkerSettings;
    }).pipe(
      Effect.provide(
        SettingsLayer.layer.pipe(
          Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))),
        ),
      ),
    ),
  );

describe("the worker's settings", () => {
  it.effect("are read from the ConfigProvider the layer is built under", () =>
    Effect.gen(function* () {
      const read = yield* settingsFrom({
        WORKER_ID: "worker-under-test",
        WORKSPACE_IMAGE_GC_ENABLED: "false",
        SEALANTD_SENTRY_DSN: "https://k3y@sentry.example.com/10",
      });
      expect(Exit.isSuccess(read)).toBe(true);
      if (!Exit.isSuccess(read)) return;
      expect(read.value).toMatchObject({
        WORKER_ID: "worker-under-test",
        WORKSPACE_IMAGE_GC_ENABLED: false,
        SEALANTD_SENTRY_DSN: "https://k3y@sentry.example.com/10",
        DOCKER_SOCKET_PATH: "/var/run/docker.sock",
      });
    }),
  );

  it.effect("refuse a setting the schema refuses with WorkerConfigError, which exits 78", () =>
    Effect.gen(function* () {
      for (const env of [
        { WORKSPACE_IMAGE_BUILD_STALL_MS: "3000000" },
        { DEFAULT_RUNTIME_ADAPTER: "host-vm" },
        { WORKSPACE_LAUNCH_LEASE_MS: "soon" },
      ]) {
        const read = yield* settingsFrom(env);
        expect(Exit.isFailure(read)).toBe(true);
        const reason = Exit.isFailure(read) ? read.cause.reasons[0] : undefined;
        const failure = reason !== undefined && "error" in reason ? reason.error : undefined;
        expect(failure).toBeInstanceOf(WorkerConfigError);
        expect(Runtime.getErrorExitCode(failure)).toBe(78);
        expect(String(failure)).toContain(Object.keys(env)[0]);
      }
    }),
  );

  it.effect("exit 78 through the entrypoint's observedMain when refused", () =>
    Effect.gen(function* () {
      // What `index.ts` runs: the launch wrapped in observedMain, then runMain's default teardown.
      const exit = yield* Effect.exit(
        Layer.launch(
          SettingsLayer.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromEnv({ env: { DEFAULT_RUNTIME_ADAPTER: "host-vm" } }),
              ),
            ),
          ),
        ).pipe(observedMain),
      );
      const codes: Array<number> = [];
      Runtime.defaultTeardown(exit, (code) => codes.push(code));
      expect(codes).toEqual([78]);
    }),
  );
});
