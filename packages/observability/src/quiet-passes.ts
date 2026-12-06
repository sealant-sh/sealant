/**
 * A periodic sweep pass that found nothing to do leaves no trace (SLNT-1590). Sealant's worker
 * sweeps run every few seconds; each idle poll started a trace of its own, tens of thousands a day
 * saying only that no row was due. A pass under {@link quietWhenIdle} is held in memory until it
 * ends, and exported only when it did something: wrote to Postgres, called out over HTTP, called
 * `sealantd`, published a job, or failed.
 */
import { Context, Effect, Exit, Fiber, Option, Tracer } from "effect";

/** Whether root spans started on this fiber are periodic sweep passes, kept only when busy. */
export const QuietWhenIdle: Context.Reference<boolean> = Context.Reference<boolean>(
  "@sealant/observability/quiet-passes/QuietWhenIdle",
  { defaultValue: () => false },
);

/** `self`, a periodic sweep: each of its passes is exported only when it did something. */
export const quietWhenIdle = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.provideService(self, QuietWhenIdle, true);

/** A SQL statement that changes state, or notifies listeners. */
const WRITE = /^\s*(?:insert|update|delete|merge|truncate|select\s+pg_notify)\b/i;

/** Whether `span`, ending with `exit`, did something a periodic pass is worth keeping for. */
const isBusy = (span: Tracer.Span, exit: Exit.Exit<unknown, unknown>): boolean => {
  if (Exit.isFailure(exit)) return true;
  if (span.attributes.has("http.request.method")) return true;
  if (span.attributes.has("sealantd.method")) return true;
  if (span.attributes.has("messaging.system")) return true;
  const query = span.attributes.get("db.query.text");
  return typeof query === "string" && WRITE.test(query);
};

/** A pass held back until it ends: its child spans' end callbacks, in completion order. */
interface HeldPass {
  busy: boolean;
  readonly ended: Array<() => void>;
}

/** A pass holds at most this many spans; past it, it is released as-is so memory stays bounded. */
const MAX_HELD = 2_000;
/** Recently dropped idle trace IDs, so any late child span of a dropped pass is dropped too. */
const MAX_DROPPED = 1_000;

/** Sends everything a pass held: it did something, and later spans in the trace go as they end. */
const release = (pass: HeldPass) => {
  pass.busy = true;
  for (const end of pass.ended.splice(0)) end();
};

/**
 * `tracer`, holding each root trace started under {@link QuietWhenIdle} until it ends, and
 * dropping it silently if it was idle.
 */
export const quietIdlePasses = (tracer: Tracer.Tracer): Tracer.Tracer => {
  const held = new Map<string, HeldPass>();
  const dropped = new Set<string>();

  return Tracer.make({
    ...tracer,
    span: (options) => {
      const span = tracer.span(options);
      if (!span.sampled) return span;
      const traceId = span.traceId;
      const isRoot = options.root || Option.isNone(options.parent);
      if (isRoot) {
        if (Fiber.getCurrent()?.getRef(QuietWhenIdle) !== true) return span;
        held.set(traceId, { busy: false, ended: [] });
      } else if (!held.has(traceId) && !dropped.has(traceId)) {
        return span;
      }
      const end = span.end.bind(span);
      span.end = (endTime, exit) => {
        if (dropped.has(traceId)) return;
        const pass = held.get(traceId);
        if (pass === undefined || pass.busy) {
          end(endTime, exit);
          if (isRoot) held.delete(traceId);
          return;
        }
        if (isBusy(span, exit)) {
          release(pass);
          end(endTime, exit);
          if (isRoot) held.delete(traceId);
          return;
        }
        if (!isRoot) {
          // Held spans all succeeded (a failure releases the pass): keep no result in memory.
          pass.ended.push(() => end(endTime, Exit.void));
          if (pass.ended.length >= MAX_HELD) release(pass);
          return;
        }
        // The pass ended idle: drop the root and remember its traceId for any straggling children.
        held.delete(traceId);
        dropped.add(traceId);
        if (dropped.size > MAX_DROPPED) {
          const oldest = dropped.values().next();
          if (oldest.done !== true) dropped.delete(oldest.value);
        }
      };
      return span;
    },
  });
};
