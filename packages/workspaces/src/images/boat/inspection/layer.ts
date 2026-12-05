import { Effect, Layer } from "effect";

import { createNativeRecipe } from "../recipe.js";
import { NativeBuildError } from "../runtime-bundle.js";
import {
  BoatImageInspection,
  type BoatImageInspectionService,
  BoatInspectionBundle,
} from "./service.js";

/** No provider, journal, catalog reservation or publication mutation occurs during inspection. */
const make: Effect.Effect<BoatImageInspectionService, never, BoatInspectionBundle> = Effect.gen(
  function* () {
    const bundle = yield* BoatInspectionBundle;
    return BoatImageInspection.of({
      plan: (spec) =>
        Effect.tryPromise({
          try: () => createNativeRecipe(spec, bundle),
          catch: () => new NativeBuildError({ code: "native-recipe-io-failed" }),
        }).pipe(
          Effect.flatMap((result) =>
            result.ok ? Effect.succeed({ planHash: result.value.hash }) : Effect.fail(result.error),
          ),
        ),
    });
  },
);

export const layer: Layer.Layer<BoatImageInspection, never, BoatInspectionBundle> = Layer.effect(
  BoatImageInspection,
  make,
);
