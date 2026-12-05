import {
  boatConnectMaterial,
  BoatRunControl,
  targetDerivationOptionsFromEnv,
} from "@sealant/workspaces";
import { Effect, Option } from "effect";

import { ApiEnv } from "../config/service.js";

/**
 * How this process reaches a run's daemon: the env-derived options (TLS, bearer, MicroVM endpoint
 * tokens), plus Boat when the deployment gave the API its Boat key. A Boat connection reuses the
 * hosted access Boat gave the run in the last minute, or asks Boat for it.
 */
export const requestTargetOptions = Effect.gen(function* () {
  const env = yield* ApiEnv;
  const boat = yield* Effect.serviceOption(BoatRunControl);
  if (Option.isNone(boat)) return targetDerivationOptionsFromEnv(env);
  // Target derivation is Promise code: the read runs on this request's services, span and
  // observers, captured here once.
  const run = Effect.runPromiseWith(yield* Effect.context());
  return {
    ...targetDerivationOptionsFromEnv(env),
    boatConnectMaterial: boatConnectMaterial(boat.value, run),
  };
});
