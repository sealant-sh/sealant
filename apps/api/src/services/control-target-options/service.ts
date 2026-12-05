import type { SealantTargetDerivationOptions } from "@sealant/workspaces";
import { Context } from "effect";

/**
 * How this process reaches a run's daemon, from its settings: client TLS, the bearer token, and the
 * process's one MicroVM endpoint-token store. The API root provides it once (`layer.ts`), so every
 * request shares the tokens.
 *
 * The default holds no control credentials: it reaches a Docker daemon, which needs none, and
 * refuses every target that does (an unauthenticated websocket is never opened), so a graph that
 * forgets the layer fails closed.
 */
export const ControlTargetOptions = Context.Reference<SealantTargetDerivationOptions>(
  "@sealant/api/services/control-target-options/ControlTargetOptions",
  { defaultValue: () => ({}) },
);
