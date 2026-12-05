import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { respond } from "./inference.module.js";

export const InferenceHandlers = HttpApiBuilder.group(ControlPlaneAPI, "inference", (handlers) => {
  return handlers.handle("respond", ({ payload }) => respond(payload));
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "inference">>(),
  Layer.satisfiesErrorType<never>(),
);
