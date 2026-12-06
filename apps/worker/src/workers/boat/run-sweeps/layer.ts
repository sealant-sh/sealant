import { Effect, Layer, Option } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatStacks } from "../stacks/service.js";
import { BoatRunSweeps, type BoatRunSweepsService } from "./service.js";

/**
 * Accounts swept at once. Each account's sweep holds requests to Boat in flight under its own key
 * and reads the worker's database; 8 keeps a sweep over many accounts inside the worker's database
 * pool (postgres.js's default of 10 connections) without queueing behind it.
 */
const ACCOUNTS_AT_ONCE = 8;

export const make: Effect.Effect<BoatRunSweepsService, never, BoatAccounts | BoatStacks> =
  Effect.gen(function* () {
    const { gateway, allocationsOnly } = yield* BoatAccounts;
    const stacks = yield* BoatStacks;
    return {
      sweptStacks: stacks.swept,
      reach:
        gateway === undefined
          ? undefined
          : () =>
              stacks.swept().pipe(
                Effect.flatMap((swept) =>
                  Effect.forEach(swept, (stack) => stack.reach?.() ?? Effect.succeed([]), {
                    concurrency: ACCOUNTS_AT_ONCE,
                  }),
                ),
                Effect.map((links) => links.flat()),
              ),
      reopenCarriers:
        gateway === undefined
          ? undefined
          : () =>
              stacks.swept().pipe(
                Effect.flatMap((swept) =>
                  Effect.forEach(
                    swept,
                    (stack) => stack.reopenCarriers?.() ?? Effect.succeed({ runIds: [] }),
                    { concurrency: ACCOUNTS_AT_ONCE },
                  ),
                ),
                Effect.map((reopened) => ({ runIds: reopened.flatMap((each) => each.runIds) })),
              ),
      verifyBearers: allocationsOnly
        ? undefined
        : () =>
            stacks.swept().pipe(
              Effect.flatMap((swept) =>
                Effect.forEach(
                  swept,
                  (stack) =>
                    stack.verifyBearers?.() ?? Effect.succeed({ checked: 0, unopened: [] }),
                  { concurrency: ACCOUNTS_AT_ONCE },
                ),
              ),
              Effect.map((results) => ({
                checked: results.reduce((sum, each) => sum + each.checked, 0),
                unopened: results.flatMap((each) => each.unopened),
              })),
            ),
      applyLink: allocationsOnly
        ? undefined
        : (runId: string) =>
            stacks
              .ofRun(runId)
              .pipe(
                Effect.flatMap((stack) =>
                  stack?.applyLink === undefined
                    ? Effect.succeed("pending" as const)
                    : stack.applyLink(runId),
                ),
              ),
    };
  });

/** Over the worker's settings and stacks. */
export const layer: Layer.Layer<BoatRunSweeps, never, BoatAccounts | BoatStacks> = Layer.effect(
  BoatRunSweeps,
  Effect.map(make, Option.some),
);
