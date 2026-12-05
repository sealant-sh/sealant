import { ControlPlaneAPI } from "@sealant/api-contracts";
import { HttpApiBuilder } from "effect/http-api";

import { resolvePackage } from "./packages.module.js";

export const PackagesHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "packages",
  (handlers) => {
    return handlers.handle("resolvePackage", ({ query }) => resolvePackage(query));
  },
);
