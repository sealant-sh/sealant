import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { getIndex, getSetupState, health, ready } from "./system.module.js";

export const SystemHandlers = HttpApiBuilder.group(ControlPlaneAPI, "system", (handlers) => {
  return handlers
    .handle("getIndex", () => getIndex())
    .handle("health", () => health())
    .handle("ready", () => ready())
    .handle("getSetupState", () => getSetupState());
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "system">>(),
  Layer.satisfiesErrorType<never>(),
);
