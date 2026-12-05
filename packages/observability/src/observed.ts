/**
 * The observers a sealant server process installs: Effect's own OTLP exporters for its spans and
 * log lines, a Sentry client for its errors, and the credential redaction over all three, so every
 * exporter receives only redacted data.
 *
 * An Effect-launched process (the API, the worker) provides {@link ProcessObservedLayer}: its
 * observers for every fiber of its graph. Promise code inside such a process runs its effects
 * through a runner its owner captured from that graph, never as a root of its own. A process whose
 * work is Promise code (the SSH gateway's ssh2 server) makes its {@link ProcessErrors} once, in the
 * layer that launches it, and hands its capture to its boundaries.
 */
import {
  Duration,
  Effect,
  ErrorReporter,
  Layer,
  Option,
  References,
  Tracer,
} from "effect";
import { FetchHttpClient } from "effect/http";
import {
  OtlpLogger,
  OtlpSerialization,
  OtlpTracer,
} from "effect/observability";

import type { ObservabilityConfig, ObservabilitySetting } from "./config.js";
import { CredentialRedactionLayer } from "./redaction.js";
import { sentryShapedTracer } from "./sentry-span.js";
import {
  type CaptureContext,
  makeSentryErrors,
  type SentryErrors,
} from "./sentry.js";

/** How long shutdown waits for the last spans, logs and errors to leave. */
export const SHUTDOWN_FLUSH = Duration.seconds(2);
const EXPORT_INTERVAL = Duration.seconds(5);
const MAX_BATCH = 512;

/** Span attributes that identify a person rather than the request, never exported. */
const DROPPED_ATTRIBUTES: ReadonlySet<string> = new Set([
  "client.address",
  "user_agent.original",
]);

/** A name the telemetry contract shapes: `<product>.<area>.<operation>`, lower snake case. */
const NAMED_WORK = /^[a-z][a-z0-9_]*\.[a-z][a-z0-9_]*\.[a-z0-9_.]+$/;

/**
 * Whether a span may start a trace: a request (`server`), a job delivery (`consumer`), or work
 * named by the contract (a sweep, a timer, a startup task). Anything else as a root (a lone query,
 * a layer's construction, a function-named helper) is work that ran outside any of those, and a
 * trace of it alone tells the reader nothing.
 */
export const mayStartTrace = (name: string, kind: Tracer.SpanKind): boolean =>
  kind === "server" || kind === "consumer" || NAMED_WORK.test(name);

/**
 * `tracer`, deciding sampling at `rate` for the traces this process starts (a root span), keeping
 * the decision a parent made (a local parent's, or a remote one's `traceparent` flag), and dropping
 * the attributes in {@link DROPPED_ATTRIBUTES}. A root that {@link mayStartTrace} refuses is never
 * sampled, so neither it nor anything beneath it is exported.
 */
export const samplingTracer = (
  tracer: Tracer.Tracer,
  rate: number,
  random: () => number = Math.random,
): Tracer.Tracer =>
  Tracer.make({
    ...tracer,
    span: (options) => {
      const root = options.root || Option.isNone(options.parent);
      const span = tracer.span({
        ...options,
        sampled:
          options.sampled &&
          (!root ||
            (mayStartTrace(options.name, options.kind) &&
              (rate >= 1 || random() < rate))),
      });
      const attribute = span.attribute.bind(span);
      span.attribute = (key, value) => {
        if (!DROPPED_ATTRIBUTES.has(key)) attribute(key, value);
      };
      return span;
    },
  });

const resourceOf = (config: ObservabilityConfig) => ({
  serviceName: config.serviceName,
  ...(config.release === undefined ? {} : { serviceVersion: config.release }),
  attributes: {
    "deployment.environment.name": config.environment,
    "sentry.environment": config.environment,
    ...(config.release === undefined
      ? {}
      : { "sentry.release": config.release }),
  },
});

/** The exporters for `config` and the Sentry client, before redaction. */
const exportersLayer = (
  config: ObservabilityConfig,
  sentry: SentryErrors,
): Layer.Layer<never> => {
  const shared = {
    resource: resourceOf(config),
    headers: config.otlp.headers,
    exportInterval: EXPORT_INTERVAL,
    maxBatchSize: MAX_BATCH,
    shutdownTimeout: SHUTDOWN_FLUSH,
  };
  const otlp = Layer.mergeAll(
    OtlpTracer.layer({ url: `${config.otlp.baseUrl}/v1/traces`, ...shared }),
    OtlpLogger.layer({
      url: `${config.otlp.baseUrl}/v1/logs`,
      ...shared,
      mergeWithExisting: true,
      excludeLogSpans: true,
    }),
  ).pipe(
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
  );

  const sampling = Layer.effect(
    Tracer.Tracer,
    Effect.map(Effect.tracer, (tracer) =>
      samplingTracer(
        sentryShapedTracer(tracer, {
          release: config.release,
          environment: config.environment,
        }),
        config.tracesSampleRate,
      ),
    ),
  );
  const errors = Layer.mergeAll(
    ErrorReporter.layer([sentry.reporter], { mergeWithExisting: true }),
    // Errors queued at shutdown get the same bounded wait as spans and logs.
    Layer.effectDiscard(
      Effect.addFinalizer(() =>
        Effect.promise(() => sentry.flush(Duration.toMillis(SHUTDOWN_FLUSH))),
      ),
    ),
  );
  // Merged, not only provided: `otlp` installs the OTLP logger (and the tracer `sampling` wraps)
  // as references, and the program's own fibers must log through it. `provide` would drop it.
  return Layer.mergeAll(sampling, errors).pipe(Layer.provideMerge(otlp));
};

/**
 * Telemetry off: no span is made (Effect's tracer hands out placeholders) and no trace context
 * leaves the process, neither on an HTTP request nor in a carrier (`currentTraceCarrier`).
 */
export const TracingOffLayer: Layer.Layer<never> = Layer.mergeAll(
  Layer.succeed(References.TracerEnabled, false),
  Layer.succeed(Tracer.DisablePropagation, true),
);

/**
 * The redaction over whatever exporters `setting` turns on: provide it to the program, above every
 * other layer whose observations should be exported. With telemetry off it is the redaction with
 * tracing off ({@link TracingOffLayer}).
 */
export const ObservedLayer: (
  setting: ObservabilitySetting,
  sentry?: SentryErrors,
) => Layer.Layer<never> = (
  setting,
  sentry = setting.kind === "on" ? makeSentryErrors(setting.config) : undefined,
) =>
  setting.kind === "on" && sentry !== undefined
    ? CredentialRedactionLayer.pipe(
        Layer.provide(exportersLayer(setting.config, sentry)),
      )
    : Layer.mergeAll(CredentialRedactionLayer, TracingOffLayer);

/** One sentence for the process's startup log saying where its telemetry goes. */
export const describeSetting = (setting: ObservabilitySetting): string => {
  switch (setting.kind) {
    case "off":
      return "telemetry: off (no SENTRY_DSN)";
    case "invalid":
      return `telemetry: off, ${setting.reason}`;
    case "on":
      return `telemetry: traces and logs to ${new URL(setting.config.otlp.baseUrl).host}, errors to Sentry (${setting.config.environment}${setting.config.release === undefined ? "" : `, ${setting.config.release}`})`;
  }
};

/**
 * `setting`'s observers for an Effect-launched process (the API, the worker), provided to every
 * fiber of the graph above it. Provide it last, so it is released last: its release flushes and
 * stops every exporter. A build that fails leaves telemetry off, and says so: a process whose
 * telemetry is off should not look healthy.
 */
export const ProcessObservedLayer: (
  setting: ObservabilitySetting,
) => Layer.Layer<never> = (setting) =>
  Layer.unwrap(Effect.sync(() => ObservedLayer(setting))).pipe(
    Layer.catchCause((cause) =>
      Layer.unwrap(
        Effect.logWarning(
          "Telemetry could not start; this process runs with it off.",
          cause,
        ).pipe(Effect.as(TracingOffLayer)),
      ),
    ),
  );

/**
 * What a process whose work is Promise code (the SSH gateway) reports: the failures its Promise
 * boundaries catch, to Sentry and redacted. Its work runs no Effect program, so it has no spans to
 * export.
 */
export interface ProcessErrors {
  readonly setting: ObservabilitySetting;
  /** Report one failure a Promise boundary caught, redacted, with its span and safe tags. */
  readonly captureError: (error: unknown, context?: CaptureContext) => void;
  /** Wait (at most {@link SHUTDOWN_FLUSH}) for the errors still queued to leave. */
  readonly shutdown: () => Promise<void>;
}

/** `setting`'s error capture for a process whose work is Promise code. Make it once per process. */
export const makeProcessErrors = (
  setting: ObservabilitySetting,
): ProcessErrors => {
  const sentry =
    setting.kind === "on" ? makeSentryErrors(setting.config) : undefined;
  return {
    setting,
    captureError: sentry?.captureError ?? (() => undefined),
    shutdown: async () => {
      await sentry?.flush(Duration.toMillis(SHUTDOWN_FLUSH));
    },
  };
};
