import { Context, Effect, Layer } from "effect";

import { makeHub } from "./hub.js";
import { ControlPlaneEventBus, ControlPlaneEventBusTest } from "./service.js";

/**
 * The bus with no database: {@link ControlPlaneEventBusTest} publishes what a NOTIFY would, and
 * subscribers see it as they would the real bus's events.
 */
export const layerMemory: Layer.Layer<ControlPlaneEventBus | ControlPlaneEventBusTest> =
  Layer.effectContext(
    Effect.map(makeHub, ({ publish, subscribe, subscribers }) =>
      Context.make(ControlPlaneEventBus, ControlPlaneEventBus.of({ subscribe })).pipe(
        Context.add(
          ControlPlaneEventBusTest,
          ControlPlaneEventBusTest.of({ publish, subscribers }),
        ),
      ),
    ),
  );
