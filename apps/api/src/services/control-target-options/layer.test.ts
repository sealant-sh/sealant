import { describe, expect, it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { testApiEnv } from "../../config/api-env.fixture.js";
import * as ControlTargetOptionsLayer from "./layer.js";
import { ControlTargetOptions } from "./service.js";

const optionsFor = (env: Readonly<Record<string, string>>) =>
  Effect.gen(function* () {
    const process = yield* ControlTargetOptions;
    const request = yield* ControlTargetOptionsLayer.requestTargetOptions;
    return { process, request };
  }).pipe(Effect.provide(ControlTargetOptionsLayer.layer.pipe(Layer.provide(testApiEnv(env)))));

describe("the API's control target options", () => {
  it.effect("hold no credentials until the layer provides them", () =>
    Effect.gen(function* () {
      expect(yield* ControlTargetOptions).toEqual({});
    }),
  );

  it.effect("come from the settings, with one MicroVM token store for every request", () =>
    Effect.gen(function* () {
      const { process, request } = yield* optionsFor({
        SEALANT_CONTROL_BEARER_TOKEN: "bearer",
        SEALANT_MICROVM_REGION: "eu-central-1",
      });
      expect(process.controlBearerToken).toBe("bearer");
      expect(process.microvmConnectMaterial).toBeTypeOf("function");
      // A request reads the process's options, not a copy built for it.
      expect(request.microvmConnectMaterial).toBe(process.microvmConnectMaterial);
    }),
  );

  it.effect("reach no MicroVMs without a region", () =>
    Effect.gen(function* () {
      const { process } = yield* optionsFor({});
      expect(process.microvmConnectMaterial).toBeUndefined();
    }),
  );
});
