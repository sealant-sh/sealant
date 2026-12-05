import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { resolvePackage } from "./packages.module.js";

export const PackagesHandlers = HttpApiBuilder.group(ControlPlaneAPI, "packages", (handlers) => {
  return handlers.handle("resolvePackage", ({ query }) => resolvePackage(query));
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "packages">>(),
  Layer.satisfiesErrorType<never>(),
);
