import { Readable } from "node:stream";

import { Layer } from "effect";

import { layerFromOptions, type NodeImageSourceOptions } from "./layer.js";
import type { NodeImageManifest, NodeImageSource } from "./service.js";

export interface MemoryNodeImageFixture {
  readonly manifest: NodeImageManifest;
  readonly bytes: Uint8Array;
}

/** In-memory {@link NodeImageSource} backed by scripted archive payloads for deterministic tests. */
export const layerMemoryWith = (
  images: ReadonlyMap<string, MemoryNodeImageFixture>,
  options: Pick<
    NodeImageSourceOptions,
    "maxArchiveBytes" | "maxConcurrentPulls" | "idleTimeout"
  > = {},
): Layer.Layer<NodeImageSource> =>
  layerFromOptions({
    ...options,
    inspectDockerImage: async (digest) => images.get(digest)?.manifest ?? null,
    spawnDockerSave: (digest) => {
      const fixture = images.get(digest);
      const data = fixture?.bytes ?? new Uint8Array(0);
      const stdout = Readable.from([data]);
      return {
        stdout,
        waitExit: async () => ({ code: fixture === undefined ? 1 : 0, stderr: "" }),
        kill: () => {
          stdout.destroy();
        },
      };
    },
  });

export const layerMemory: Layer.Layer<NodeImageSource> = layerMemoryWith(new Map());
