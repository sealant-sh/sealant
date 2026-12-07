import { type Config, Effect, Layer } from "effect";

import * as ResourceTunnelCarrierLayer from "../../resource-tunnel/carrier/layer.js";
import { ResourceTunnelCarrier } from "../../resource-tunnel/carrier/service.js";
import {
  BoatTunnelCarrier,
  type BoatTunnelCarrierInput,
  type BoatTunnelCarrierOptions,
} from "./service.js";

/** Re-exported Boat carrier timing config backed by the shared resource tunnel carrier config. */
export const BoatTunnelCarrierConfig: Config.Config<BoatTunnelCarrierOptions> =
  ResourceTunnelCarrierLayer.ResourceTunnelCarrierConfig;

/**
 * Boat-typed view over the shared {@link ResourceTunnelCarrier} so Boat VMs and paired personal
 * compute nodes share one WireGuard-over-WebSocket carrier implementation (ADR 0030 §4.B).
 */
const make: Effect.Effect<BoatTunnelCarrier["Service"], never, ResourceTunnelCarrier> = Effect.map(
  ResourceTunnelCarrier,
  (shared) =>
    BoatTunnelCarrier.of({
      ensure: <E>(input: BoatTunnelCarrierInput<E>) =>
        shared.ensure({
          kind: "boat-ws",
          runId: input.runId,
          connection: input.connection,
          gateway: input.gateway,
        }),
      release: (runId) => shared.release(runId),
      attached: (runId) => shared.attached(runId),
      settled: (runId) => shared.settled(runId),
    }),
);

export const layerNoDeps: Layer.Layer<BoatTunnelCarrier, never, ResourceTunnelCarrier> =
  Layer.effect(BoatTunnelCarrier, make);

export const layer: Layer.Layer<BoatTunnelCarrier, Config.ConfigError> = layerNoDeps.pipe(
  Layer.provide(ResourceTunnelCarrierLayer.layer),
);
