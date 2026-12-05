/**
 * Per-fiber context every SDK call reads: who it acts for and how urgent it is. Both are
 * `Context.Reference`s with a truthful default, so they add no requirement and one shared layer
 * serves every caller:
 *
 *   workspaces.get(id).pipe(Effect.provideService(ActingOwner, userId))
 *
 * scopes one call to one user, with no client per user. Forked fibers inherit both, so a scope set
 * around a request handler reaches everything the handler starts.
 */
import { Context, Effect } from "effect";

import { SealantConfig } from "./config/service.js";

/**
 * The user a call acts for. Unset (`undefined`), a call acts for `SealantConfig.ownerUserId`. A
 * service key may act for any owner; a user's access token only for its own.
 */
export const ActingOwner = Context.Reference<string | undefined>(
  "@sealant/sdk/effect/context/ActingOwner",
  {
    defaultValue: () => undefined,
  },
);

/**
 * How a request is queued at the control plane. `interactive` may use capacity the server keeps for
 * a person waiting on the answer (a keystroke, a click); `normal` is everything else. Unset, the
 * operation decides: session controls go `interactive`, everything else `normal`.
 */
export type RequestPriorityLevel = "normal" | "interactive";

/** The caller's priority for the requests a call makes (see {@link RequestPriorityLevel}). */
export const RequestPriority = Context.Reference<RequestPriorityLevel | undefined>(
  "@sealant/sdk/effect/context/RequestPriority",
  { defaultValue: () => undefined },
);

/** The owner the current fiber acts for: `ActingOwner`, else the configured owner. */
export const currentOwner: Effect.Effect<string, never, SealantConfig> = Effect.gen(function* () {
  const acting = yield* ActingOwner;
  if (acting !== undefined) return acting;
  const config = yield* SealantConfig;
  return config.ownerUserId;
});
