/**
 * The error a contract endpoint's call fails with, read off the derived client's own type: every
 * error the contract declares for it (the endpoint's, the admission middleware's), with transport
 * and decode failures as `SealantTransportError`. A service method's error type is its endpoint's,
 * so a change to the contract moves it.
 */
import type { Effect } from "effect";

import type { ControlPlaneClient } from "./api-client/service.js";
import type { Transported } from "./errors.js";

export type EndpointError<
  Group extends keyof ControlPlaneClient,
  Name extends keyof ControlPlaneClient[Group],
> = ControlPlaneClient[Group][Name] extends (
  ...args: never
) => Effect.Effect<unknown, infer E, unknown>
  ? Transported<E>
  : never;
