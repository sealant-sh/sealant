import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  getRegistry,
  getRegistryManifest,
  listRegistryExtensions,
  listRegistryTags,
  pingRegistry,
} from "./registries.module.js";

export const RegistriesHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "registries",
  (handlers) => {
    return handlers
      .handle("getRegistry", ({ params }) => getRegistry(params.registryId))
      .handle("pingRegistry", ({ params }) => pingRegistry(params.registryId))
      .handle("listRegistryExtensions", ({ params }) => listRegistryExtensions(params.registryId))
      .handle("listRegistryTags", ({ params, query }) =>
        listRegistryTags({
          registryId: params.registryId,
          query,
        }),
      )
      .handle("getRegistryManifest", ({ params, query }) =>
        getRegistryManifest({
          registryId: params.registryId,
          query,
        }),
      );
  },
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "registries">>(),
  Layer.satisfiesErrorType<never>(),
);
