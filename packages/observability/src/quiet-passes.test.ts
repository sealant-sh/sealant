import { describe, expect, it } from "@effect/vitest";
import { Effect, Tracer } from "effect";

import { quietIdlePasses, quietWhenIdle } from "./quiet-passes.js";

/** A tracer that keeps the name of every span that ended, as an exporter would see it. */
const recording = () => {
  const sent: Array<string> = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = Tracer.nativeTracer.span(options);
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        sent.push(options.name);
        end(endTime, exit);
      };
      return span;
    },
  });
  return { sent, tracer: quietIdlePasses(tracer) };
};

const query = (text: string) =>
  Effect.annotateCurrentSpan("db.query.text", text).pipe(
    Effect.withSpan("postgres", { kind: "client" }),
  );

const pass = <E>(work: Effect.Effect<void, E>) =>
  work.pipe(Effect.withSpan("sealant.run.reap_stranded"));

describe("quietIdlePasses", () => {
  it.effect("drops a periodic pass that only read", () =>
    Effect.gen(function* () {
      const { sent, tracer } = recording();
      yield* pass(query("select * from runs where status = $1")).pipe(
        quietWhenIdle,
        Effect.withTracer(tracer),
      );
      expect(sent).toEqual([]);
    }),
  );

  it.effect(
    "exports the whole pass when it wrote, called HTTP, called sealantd, published or failed",
    () =>
      Effect.gen(function* () {
        const { sent, tracer } = recording();
        yield* Effect.gen(function* () {
          yield* pass(Effect.andThen(query("select 1"), query("update runs set status = $1")));
          yield* pass(Effect.annotateCurrentSpan("http.request.method", "POST"));
          yield* pass(Effect.annotateCurrentSpan("sealantd.method", "health"));
          yield* pass(Effect.annotateCurrentSpan("messaging.system", "pg-boss"));
          yield* pass(Effect.fail("lost")).pipe(Effect.ignore);
        }).pipe(quietWhenIdle, Effect.withTracer(tracer));
        expect(sent).toEqual([
          "postgres",
          "postgres",
          "sealant.run.reap_stranded",
          "sealant.run.reap_stranded",
          "sealant.run.reap_stranded",
          "sealant.run.reap_stranded",
          "sealant.run.reap_stranded",
        ]);
      }),
  );

  it.effect("leaves traces untouched outside quietWhenIdle", () =>
    Effect.gen(function* () {
      const { sent, tracer } = recording();
      yield* pass(query("select 1")).pipe(Effect.withTracer(tracer));
      expect(sent).toEqual(["postgres", "sealant.run.reap_stranded"]);
    }),
  );
});
