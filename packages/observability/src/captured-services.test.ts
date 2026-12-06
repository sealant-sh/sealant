import { describe, expect, it } from "@effect/vitest";
import { Context, Effect, Exit, Layer, References, Scope } from "effect";

import { captureServices } from "./captured-services.js";

class Store extends Context.Service<Store, { readonly name: string }>()(
  "@sealant/observability/captured-services/Store/Test",
) {}

const StoreLayer = Layer.succeed(Store, { name: "store" });

/** Captures under a scope and annotations of its own, then runs a scoped call on the capture. */
const callOn = <R extends Store>(capture: Effect.Effect<Context.Context<R>, never, Store>) =>
  Effect.gen(function* () {
    const released: Array<string> = [];
    const captureScope = yield* Scope.make();
    const captured = yield* capture.pipe(
      Effect.provide(StoreLayer),
      Effect.annotateLogs("captured", "yes"),
      Scope.provide(captureScope),
    );
    const callerScope = yield* Scope.make();
    const seen = yield* Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(() => released.push("call")));
      return {
        store: (yield* Store).name,
        annotations: yield* References.CurrentLogAnnotations,
      };
    }).pipe(
      Effect.provideContext(captured),
      Effect.annotateLogs("caller", "yes"),
      Scope.provide(callerScope),
    );
    yield* Scope.close(callerScope, Exit.void);
    const releasedWithCaller = [...released];
    yield* Scope.close(captureScope, Exit.void);
    return { ...seen, releasedWithCaller };
  });

describe("captureServices", () => {
  it.effect("keeps the caller's scope and log annotations when the capture is provided", () =>
    Effect.gen(function* () {
      const seen = yield* callOn(captureServices<Store>());
      expect(seen.store).toBe("store");
      expect(seen.annotations).toEqual({ caller: "yes" });
      expect(seen.releasedWithCaller).toEqual(["call"]);
    }),
  );

  it.effect("is needed: a whole captured context swaps in the capturing fiber's scope", () =>
    Effect.gen(function* () {
      const seen = yield* callOn(Effect.context<Store>());
      expect(seen.annotations).toEqual({ captured: "yes" });
      // The call's finalizer went to the capturing scope, so closing the caller's released nothing.
      expect(seen.releasedWithCaller).toEqual([]);
    }),
  );
});
