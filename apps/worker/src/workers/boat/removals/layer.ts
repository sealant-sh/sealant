import { BoatRunRepo, NativePublicationRepo, NativePublicationRetentionRepo } from "@sealant/db";
import { captureServices } from "@sealant/workspaces";
import { Effect, Layer, Option, Result, type Scope } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { BoatAccountOwners, type AssemblyContext } from "../owners.js";
import { accountKey, stackFailure, type StackCall } from "../shared.js";
import { BoatStacks } from "../stacks/service.js";
import { BoatAccountRemovals, type BoatAccountRemovalsService } from "./service.js";

export const make: Effect.Effect<
  BoatAccountRemovalsService,
  never,
  BoatAccounts | BoatStacks | AssemblyContext | Scope.Scope
> = Effect.gen(function* () {
  const { directory } = yield* BoatAccounts;
  const stacks = yield* BoatStacks;
  const context = yield* captureServices<AssemblyContext>();
  const onAssembly = <A, E>(effect: Effect.Effect<A, E, AssemblyContext>): StackCall<A> =>
    effect.pipe(Effect.provideContext(context), Effect.mapError(stackFailure));

  /**
   * One pass of the removals asked for: each such account's saved images are deleted from its Boat
   * account (through its catalog, which refuses any still pinned), and once it holds none and has
   * no run left to settle, its sealed key is erased. Only a worker that builds images removes them.
   */
  const reconcileRemovals = () =>
    Effect.gen(function* () {
      const report: { accountId: string; outcome: "removed" | "pending" }[] = [];
      for (const account of yield* directory.listRemoving().pipe(Effect.mapError(stackFailure))) {
        const outcome = yield* Effect.gen(function* () {
          const stack = yield* stacks.stackOf(account.id);
          if (stack?.catalogIn === undefined) return "pending" as const;
          const held = yield* onAssembly(
            Effect.flatMap(NativePublicationRetentionRepo, (catalog) =>
              catalog.heldByDeployment({ deploymentId: account.deploymentId, limit: 50 }),
            ),
          );
          let remaining = 0;
          for (const record of held) {
            if (record.state === "reserved" || record.state === "building") {
              remaining += 1;
              continue;
            }
            // Removed with requests that name the wallet it was made in. One sealant has not
            // found yet waits for the resolve pass; one Boat has in no wallet is reported, not
            // removed.
            const recorded = yield* onAssembly(
              Effect.flatMap(NativePublicationRepo, (catalog) =>
                catalog.wallet(record.ownership.publicationId),
              ),
            );
            if (recorded?.state === "unreachable") continue;
            if (recorded?.state !== "known") {
              remaining += 1;
              continue;
            }
            const service = yield* stack.catalogIn(recorded.wallet);
            const withdrawn = yield* onAssembly(Effect.result(service.withdraw(record.ownership)));
            if (Result.isFailure(withdrawn)) remaining += 1;
          }
          const unsettled = yield* onAssembly(
            Effect.flatMap(BoatRunRepo, (runs) =>
              runs.listUnsettled({ deploymentId: account.deploymentId, limit: 1 }),
            ),
          );
          if (remaining > 0 || held.length === 50 || unsettled.length > 0)
            return "pending" as const;
          if (
            (yield* directory.finishRemoval(account.id).pipe(Effect.mapError(stackFailure))) ===
            "held"
          )
            return "pending" as const;
          // A call that already holds the account's owners may still be finishing on them: the
          // map releases them once that call lets go, never under it.
          stacks.forget(account.id);
          yield* onAssembly(BoatAccountOwners.invalidate(accountKey(account.id)));
          return "removed" as const;
        }).pipe(Effect.orElseSucceed(() => "pending" as const));
        report.push({ accountId: account.id, outcome });
      }
      return report;
    });
  return { reconcileRemovals };
});

/** Present only where this worker launches Boat workspaces, the only kind that builds images. */
export const layer: Layer.Layer<
  BoatAccountRemovals,
  never,
  BoatAccounts | BoatStacks | AssemblyContext
> = Layer.effect(
  BoatAccountRemovals,
  Effect.gen(function* () {
    const { launches } = yield* BoatAccounts;
    return launches ? Option.some(yield* make) : Option.none();
  }),
);
