import { Effect, Layer, Stream } from "effect";

import { TelemetryQueryUnimplementedError } from "../errors.js";
import { TelemetryQuery, type TelemetryQueryService } from "../query/service.js";
import { RunTelemetry, type RunTelemetryService } from "./service.js";

const unimplemented = (name: string): TelemetryQueryUnimplementedError =>
  new TelemetryQueryUnimplementedError({
    operation: "unimplemented",
    message: `${name} is a future read model (an additional fold of the log); not implemented in the MVP.`,
  });

export const makeRunTelemetry = (query: TelemetryQueryService): RunTelemetryService => ({
  listRuns: query.listRuns,
  getTimeline: query.getTimeline,
  getEvent: query.getEvent,
  getLossReport: query.getLossReport,
  reconstructScrollback: query.reconstructScrollback,
  scrollbackChunks: query.scrollbackChunks,
  maxSequence: query.maxSequence,
  hasEpoch: query.hasEpoch,

  getRunRollup: () => Effect.fail(unimplemented("getRunRollup")),
  reconstructFileTree: () => Effect.fail(unimplemented("reconstructFileTree")),
  reconstructProcessTree: () => Effect.fail(unimplemented("reconstructProcessTree")),
  reconstructNetworkInFlight: () => Effect.fail(unimplemented("reconstructNetworkInFlight")),
  tail: () => Stream.fail(unimplemented("tail")),
});

export const make: Effect.Effect<RunTelemetry["Service"], never, TelemetryQuery> = Effect.gen(
  function* () {
    const query = yield* TelemetryQuery;
    return makeRunTelemetry(query);
  },
);

export const layer: Layer.Layer<RunTelemetry, never, TelemetryQuery> = Layer.effect(
  RunTelemetry,
  make,
);
