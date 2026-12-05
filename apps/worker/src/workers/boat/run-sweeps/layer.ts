import { Effect, Layer, Option } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatStacks } from "../stacks/service.js";
import { BoatRunSweeps, type BoatRunSweepsService } from "./service.js";

export const make: Effect.Effect<BoatRunSweepsService, never, BoatAccounts | BoatStacks> =
  Effect.gen(function* () {
    const { gateway, allocationsOnly } = yield* BoatAccounts;
    const stacks = yield* BoatStacks;
    return {
      sweptStacks: stacks.swept,
      reach:
        gateway === undefined
          ? undefined
          : async () => {
              const links = await Promise.all(
                (await stacks.swept()).map((stack) => stack.reach?.() ?? Promise.resolve([])),
              );
              return links.flat();
            },
      reopenCarriers:
        gateway === undefined
          ? undefined
          : async () => {
              const reopened = await Promise.all(
                (await stacks.swept()).map(
                  (stack) => stack.reopenCarriers?.() ?? Promise.resolve({ runIds: [] }),
                ),
              );
              return { runIds: reopened.flatMap((each) => each.runIds) };
            },
      verifyBearers: allocationsOnly
        ? undefined
        : async () => {
            const results = await Promise.all(
              (await stacks.swept()).map(
                (stack) => stack.verifyBearers?.() ?? Promise.resolve({ checked: 0, unopened: [] }),
              ),
            );
            return {
              checked: results.reduce((sum, each) => sum + each.checked, 0),
              unopened: results.flatMap((each) => each.unopened),
            };
          },
      applyLink: allocationsOnly
        ? undefined
        : async (runId: string) => {
            const stack = await stacks.ofRun(runId);
            return stack?.applyLink === undefined ? ("pending" as const) : stack.applyLink(runId);
          },
    };
  });

/** Over the worker's settings and stacks. */
export const layer: Layer.Layer<BoatRunSweeps, never, BoatAccounts | BoatStacks> = Layer.effect(
  BoatRunSweeps,
  Effect.map(make, Option.some),
);
