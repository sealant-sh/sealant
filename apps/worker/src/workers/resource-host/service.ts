import { type ResourceRuntime, type ResourceSubnets } from "@sealant/workspaces";
import { Context, Option } from "effect";

export interface ResourceHostShape {
  readonly runtime: ResourceRuntime;
  /** The subnet pools of a Docker host; a Kubernetes namespace has none. */
  readonly subnets: ResourceSubnets | undefined;
}

/** The worker's resource host, or none where its default runtime hosts no resources. */
export class ResourceHost extends Context.Service<ResourceHost, Option.Option<ResourceHostShape>>()(
  "@sealant/worker/workers/resource-host/ResourceHost",
) {}
