import type { BoatAccountId } from "@sealant/workspaces";
import { Effect, Layer, Option } from "effect";

import { BoatAccounts } from "../accounts/service.js";
import { stackFailure, type BoatImageRetention } from "../shared.js";
import { BoatStacks } from "../stacks/service.js";
import {
  BoatImageReaper,
  type BoatImageReaperReport,
  type BoatImageReaperService,
} from "./service.js";

export const make: Effect.Effect<BoatImageReaperService, never, BoatAccounts | BoatStacks> =
  Effect.gen(function* () {
    const { directory } = yield* BoatAccounts;
    const stacks = yield* BoatStacks;

    /**
     * One Boat image retention pass: in the install's own account and every stored account not
     * being removed (a removal deletes every image of its account itself), each saved image no
     * workspace can use any more is removed. Per account: what it removed, kept, or could not
     * remove yet (an obligation the next pass, or the journal sweep, finishes).
     */
    const reapImages = (policy: BoatImageRetention) =>
      Effect.gen(function* () {
        const accounts: BoatAccountId[] = [
          ...(stacks.fallback === undefined ? [] : [null]),
          ...(yield* directory.list().pipe(Effect.mapError(stackFailure)))
            .filter((account) => account.removalRequestedAt === null)
            .map((account) => account.id),
        ];
        const report: BoatImageReaperReport[] = [];
        for (const accountId of accounts) {
          const entries = yield* stacks.stackOf(accountId).pipe(
            Effect.flatMap((stack) =>
              stack?.reapImages === undefined
                ? Effect.succeed(undefined)
                : stack.reapImages(policy),
            ),
            Effect.orElseSucceed(() => [
              { id: "pass", outcome: "obligation" as const, code: "retention-failed" },
            ]),
          );
          if (entries === undefined) continue;
          report.push({
            accountId: accountId ?? "default",
            removed: entries.filter((entry) => entry.outcome === "updated").length,
            kept: entries.filter((entry) => entry.outcome === "skipped").length,
            obligations: entries
              .filter((entry) => entry.outcome === "obligation")
              .map(({ id, code }) => ({ id, code })),
          });
        }
        return report;
      });
    return { reapImages };
  });

/** Present only where this worker launches Boat workspaces, the only kind that builds images. */
export const layer: Layer.Layer<BoatImageReaper, never, BoatAccounts | BoatStacks> = Layer.effect(
  BoatImageReaper,
  Effect.gen(function* () {
    const { launches } = yield* BoatAccounts;
    return launches ? Option.some(yield* make) : Option.none();
  }),
);
