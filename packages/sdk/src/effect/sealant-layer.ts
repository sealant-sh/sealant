/**
 * The SDK's services as one layer. `SealantLayerNoInfra` leaves the infrastructure open, for an
 * Effect app that already has an `HttpClient` (its own middleware, tracer, test client) and a
 * `WebSocketConstructor`; `SealantLayer` provides fetch and the global `WebSocket` and needs only
 * the config:
 *
 *   const AppLayer = SealantLayer.pipe(Layer.provide(SealantConfigLayer.layerFromEnv))
 *
 * Every service's `layer` provides the same contract client and events layers, so the graph builds
 * one of each however many services it holds.
 */
import { Layer } from "effect";
import { FetchHttpClient, type HttpClient } from "effect/http";
import type { Socket } from "effect/socket";

import * as SealantApiClientLayer from "./api-client/layer.js";
import { SealantApiClient } from "./api-client/service.js";
import type { SealantConfig } from "./config/service.js";
import * as SealantEventsLayer from "./events/layer.js";
import type { SealantEvents } from "./events/service.js";
import * as NodesLayer from "./nodes/layer.js";
import type { Nodes } from "./nodes/service.js";
import * as RunsLayer from "./runs/layer.js";
import type { Runs } from "./runs/service.js";
import * as SessionsLayer from "./sessions/layer.js";
import type { Sessions } from "./sessions/service.js";
import { WebSocketConstructorLayer } from "./websocket.js";
import * as WorkspacesLayer from "./workspaces/layer.js";
import type { Workspaces } from "./workspaces/service.js";

/** Every service the SDK provides. */
export type SealantServices =
  | SealantApiClient
  | SealantEvents
  | Workspaces
  | Runs
  | Sessions
  | Nodes;

export const SealantLayerNoInfra: Layer.Layer<
  SealantServices,
  never,
  SealantConfig | HttpClient.HttpClient | Socket.WebSocketConstructor
> = Layer.mergeAll(
  SealantApiClientLayer.layer,
  SealantEventsLayer.layer,
  WorkspacesLayer.layer,
  RunsLayer.layer,
  SessionsLayer.layer,
  NodesLayer.layer,
);

export const SealantLayer: Layer.Layer<SealantServices, never, SealantConfig> =
  SealantLayerNoInfra.pipe(Layer.provide([FetchHttpClient.layer, WebSocketConstructorLayer]));
