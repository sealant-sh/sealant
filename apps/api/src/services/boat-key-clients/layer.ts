import { HttpBoatApi } from "@sealant/workspaces";
import { Layer } from "effect";

import { BoatKeyClients } from "./service.js";

/** {@link BoatKeyClients} over Boat's real API. */
export const layer: Layer.Layer<BoatKeyClients> = Layer.succeed(
  BoatKeyClients,
  (credential, options) =>
    HttpBoatApi.create({
      credential,
      ...(options?.organization === undefined ? {} : { organization: options.organization }),
    }),
);
