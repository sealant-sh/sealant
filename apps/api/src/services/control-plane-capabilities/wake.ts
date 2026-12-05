import { currentTraceCarrier } from "@sealant/observability";
import { Effect, Schema } from "effect";

import { RunExecPublisherService } from "./service.js";

/** Publishing a dispatched run's wake-up failed. */
class RunWakeUpError extends Schema.TaggedError<RunWakeUpError>()("RunWakeUpError", {
  runId: Schema.String,
  cause: Schema.Defect(),
}) {}

/**
 * Wakes a worker for a dispatched run, continuing the request's trace, and never fails the
 * request: the run's dispatch is already committed, so a wake-up that does not land is logged and
 * left to the worker's reaper, which wakes the dispatch again.
 */
export const wakeDispatchedRun = (runId: string) =>
  Effect.gen(function* () {
    const publisher = yield* RunExecPublisherService;
    const trace = yield* currentTraceCarrier;
    yield* Effect.tryPromise({
      try: () => publisher.wake({ runId, trace }),
      catch: (cause) => new RunWakeUpError({ runId, cause }),
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "A run's wake-up was not published; the worker's reaper wakes its dispatch again",
          error,
        ).pipe(Effect.annotateLogs({ runId })),
      ),
    );
  });
