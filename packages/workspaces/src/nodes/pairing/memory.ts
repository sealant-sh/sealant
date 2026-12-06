import { ComputeNodesRepoMemory } from "@sealant/db";
import { Layer } from "effect";

import { layerNoDeps } from "./layer.js";
import type { NodePairingService } from "./service.js";

/** In-memory pairing service backed by {@link ComputeNodesRepoMemory.layerMemory}. */
export const layerMemory: Layer.Layer<NodePairingService> = layerNoDeps.pipe(
  Layer.provide(ComputeNodesRepoMemory.layerMemory),
);
