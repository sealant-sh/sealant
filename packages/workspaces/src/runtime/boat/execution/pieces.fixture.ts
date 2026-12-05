/**
 * A run's guest execution as a test drives it: every piece, built over one guest access (so they
 * share its hosted answers, as in the worker), the repositories they read and a test's transport.
 */
import type { CredentialCipher } from "@sealant/credentials";
import type { BoatRunLaunchRepo, BoatRunRepo } from "@sealant/db";
import { Context, Effect, Layer } from "effect";

import * as BoatGuestAccessLayer from "./access/layer.js";
import * as BoatGuestBindingLayer from "./binding/layer.js";
import { BoatGuestBinding } from "./binding/service.js";
import * as BoatGuestControlLayer from "./control/layer.js";
import { BoatGuestControl } from "./control/service.js";
import * as BoatGuestLaunchLayer from "./launch/layer.js";
import { BoatGuestLaunch } from "./launch/service.js";
import * as BoatGuestNetworkLayer from "./network/layer.js";
import { BoatGuestNetwork } from "./network/service.js";
import type { BoatGuestTransportService } from "./transport.js";

/** Each piece of a run's guest execution, as a test calls it. */
export interface BoatGuestPieces {
  readonly binding: BoatGuestBinding["Service"];
  readonly launch: BoatGuestLaunch["Service"];
  readonly network: BoatGuestNetwork["Service"];
  readonly control: BoatGuestControl["Service"];
}

/** The tags of every piece. */
export type BoatGuestServices =
  | BoatGuestBinding
  | BoatGuestLaunch
  | BoatGuestNetwork
  | BoatGuestControl;

/** Every piece over one guest access, open on the repositories, cipher and transport. */
export const boatGuestLayerNoDeps: Layer.Layer<
  BoatGuestServices,
  never,
  BoatRunRepo | BoatRunLaunchRepo | CredentialCipher | BoatGuestTransportService
> = Layer.mergeAll(
  BoatGuestBindingLayer.layerNoDeps,
  BoatGuestLaunchLayer.layerNoDeps,
  BoatGuestNetworkLayer.layerNoDeps,
  BoatGuestControlLayer.layerNoDeps,
).pipe(Layer.provide(BoatGuestAccessLayer.layerNoDeps));

/** The pieces from a built context. */
export const boatGuestPiecesOf = (
  context: Context.Context<BoatGuestServices>,
): BoatGuestPieces => ({
  binding: Context.get(context, BoatGuestBinding),
  launch: Context.get(context, BoatGuestLaunch),
  network: Context.get(context, BoatGuestNetwork),
  control: Context.get(context, BoatGuestControl),
});

/** The pieces, yielded from the test's graph. */
export const boatGuestPieces: Effect.Effect<BoatGuestPieces, never, BoatGuestServices> = Effect.map(
  Effect.context<BoatGuestServices>(),
  boatGuestPiecesOf,
);

/** The pieces a test already built, handed on to another layer it builds. */
export const boatGuestLayerOf = (pieces: BoatGuestPieces): Layer.Layer<BoatGuestServices> =>
  Layer.succeedContext(
    Context.make(BoatGuestBinding, pieces.binding).pipe(
      Context.add(BoatGuestLaunch, pieces.launch),
      Context.add(BoatGuestNetwork, pieces.network),
      Context.add(BoatGuestControl, pieces.control),
    ),
  );
