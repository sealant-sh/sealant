import { ComputeNodesRepoMemory, ControlPlaneEventBusLayer } from "@sealant/db";
import { Layer } from "effect";

import { layerNoDeps } from "./layer.js";
import type { NodeWssHub } from "./service.js";

/** In-memory node WSS hub backed by memory repo and memory control-plane event bus. */
export const layerMemory: Layer.Layer<NodeWssHub> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(ComputeNodesRepoMemory.layerMemory, ControlPlaneEventBusLayer.layerMemory),
  ),
);
