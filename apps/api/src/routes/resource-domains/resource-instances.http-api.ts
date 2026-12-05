import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  archiveResourceDomain,
  archiveResourceInstance,
  purgeResourceInstance,
  getResourceInstance,
  linkResourceWorkspace,
  listResourceInstances,
  stopResourceInstance,
  upResourceInstance,
} from "./resource-instances.module.js";

export const ResourceInstancesHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "resourceInstances",
  (handlers) =>
    handlers
      .handle("upResourceInstance", ({ params, payload }) =>
        upResourceInstance(params.resourceDomainId, params.key, payload),
      )
      .handle("listResourceInstances", ({ params, query }) =>
        listResourceInstances(params.resourceDomainId, query.archived === "true"),
      )
      .handle("getResourceInstance", ({ params }) =>
        getResourceInstance(params.resourceDomainId, params.key),
      )
      .handle("stopResourceInstance", ({ params, payload }) =>
        stopResourceInstance(params.resourceDomainId, params.key, payload.by),
      )
      .handle("archiveResourceInstance", ({ params }) =>
        archiveResourceInstance(params.resourceDomainId, params.key),
      )
      .handle("purgeResourceInstance", ({ params, payload }) =>
        purgeResourceInstance(params.resourceDomainId, params.key, payload.expectedInstanceId),
      )
      .handle("linkResourceWorkspace", ({ params, payload }) =>
        linkResourceWorkspace(
          params.resourceDomainId,
          params.workspaceId,
          payload.worktreeKey,
          payload.aliases ?? null,
        ),
      )
      .handle("archiveResourceDomain", ({ params }) =>
        archiveResourceDomain(params.resourceDomainId),
      ),
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "resourceInstances">>(),
  Layer.satisfiesErrorType<never>(),
);
