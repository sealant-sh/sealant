import { it } from "@effect/vitest";
import { Effect, Layer } from "effect";

import { MainLayer } from "./main-layer.js";

it.live("the CLI's root builds", () =>
  Effect.gen(function* () {
    yield* Layer.build(MainLayer);
  }),
);
