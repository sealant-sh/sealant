import { Effect, Layer } from "effect";

import { ApiEnv } from "../../config/service.js";
import { makeServicePrincipals, resolveAuthPosture } from "../service-principals.js";
import { ServiceAuth } from "./service.js";

export const make: Effect.Effect<ServiceAuth["Service"], never, ApiEnv> = Effect.map(
  ApiEnv,
  (env) => ({
    principals: makeServicePrincipals(env.SEALANT_SERVICE_KEYS),
    posture: resolveAuthPosture({
      serviceKeys: env.SEALANT_SERVICE_KEYS,
      nodeEnv: env.NODE_ENV,
      allowOpenApi: env.SEALANT_ALLOW_OPEN_API,
    }),
  }),
);

export const layer: Layer.Layer<ServiceAuth, never, ApiEnv> = Layer.effect(ServiceAuth, make);
