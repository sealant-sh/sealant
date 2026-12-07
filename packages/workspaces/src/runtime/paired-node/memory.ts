import { ComputeNodesRepoMemory, ControlPlaneEventBusLayer } from "@sealant/db";
import { Layer } from "effect";

import { NodePairingServiceLayer, NodeWssHubLayer } from "../../nodes/index.js";
import { layerNoDeps } from "./layer.js";
import type { PairedNodeRuntimeAdapter } from "./service.js";

/** In-memory paired-node runtime adapter sharing one memory repo and memory event bus. */
export const layerMemory: Layer.Layer<PairedNodeRuntimeAdapter> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      NodePairingServiceLayer.layerNoDeps,
      NodeWssHubLayer.clientLayer.pipe(Layer.provide(NodeWssHubLayer.layerNoDeps)),
    ).pipe(
      Layer.provide(
        Layer.mergeAll(ComputeNodesRepoMemory.layerMemory, ControlPlaneEventBusLayer.layerMemory),
      ),
    ),
  ),
);
