/**
 * The runtime that runs a resource domain's instances, or the name of the runtime this Sealant
 * runs instead. Docker supports workspace and caller reach. Kubernetes supports caller reach.
 * Other providers refuse these operations by runtime name.
 */
import type { ResourceRuntime } from "@sealant/workspaces";
import { Context } from "effect";

export type ResourceRuntimeHostShape =
  | {
      readonly kind: "kubernetes";
      readonly runtime: ResourceRuntime;
      readonly secretEnvAvailable?: boolean;
    }
  | {
      readonly kind: "docker";
      readonly runtime: ResourceRuntime;
      readonly secretEnvAvailable?: boolean;
    }
  | { readonly kind: "unsupported"; readonly runtime: string };

export class ResourceRuntimeHost extends Context.Service<
  ResourceRuntimeHost,
  ResourceRuntimeHostShape
>()("@sealant/api/services/resource-runtime/ResourceRuntimeHost") {}
