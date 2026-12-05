/**
 * The CLI's composition root: the services every command yields, over the local machine. It needs
 * nothing from outside and builds nothing it can fail on; `main.ts` provides it once.
 */
import { NodeServices } from "@effect/platform-node";
import { Layer } from "effect";

import * as ControlPlaneClientLayer from "./api-client/layer.js";
import type { ControlPlaneClientService } from "./api-client/service.js";
import * as CliConfigStoreLayer from "./config-store/layer.js";
import type { CliConfigStoreService } from "./config-store/service.js";
import * as ExternalToolsLayer from "./tools/layer.js";
import type { ExternalToolsService } from "./tools/service.js";

/** Every service a command yields. */
export type CliServices =
  | NodeServices.NodeServices
  | CliConfigStoreService
  | ControlPlaneClientService
  | ExternalToolsService;

export const MainLayer: Layer.Layer<CliServices> = Layer.mergeAll(
  NodeServices.layer,
  CliConfigStoreLayer.layer,
  ControlPlaneClientLayer.layer,
  ExternalToolsLayer.layer,
);
