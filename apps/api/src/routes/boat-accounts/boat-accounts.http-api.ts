import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  checkBoatAccount,
  checkBoatInstallKey,
  createBoatAccount,
  getBoatInstallKey,
  listBoatAccounts,
  proveBoatAccount,
  removeBoatAccount,
  rotateBoatAccountKey,
  setBoatAccountOrganization,
} from "./boat-accounts.module.js";

export const BoatAccountsHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "boatAccounts",
  (handlers) =>
    handlers
      .handle("createBoatAccount", ({ payload }) => createBoatAccount(payload))
      .handle("listBoatAccounts", () => listBoatAccounts())
      .handle("rotateBoatAccountKey", ({ params, payload }) =>
        rotateBoatAccountKey(params.boatAccountId, payload),
      )
      .handle("setBoatAccountOrganization", ({ params, payload }) =>
        setBoatAccountOrganization(params.boatAccountId, payload),
      )
      .handle("checkBoatAccount", ({ params }) => checkBoatAccount(params.boatAccountId))
      .handle("getBoatInstallKey", () => getBoatInstallKey())
      .handle("checkBoatInstallKey", () => checkBoatInstallKey())
      .handle("proveBoatAccount", ({ params }) => proveBoatAccount(params.boatAccountId))
      .handle("removeBoatAccount", ({ params }) => removeBoatAccount(params.boatAccountId)),
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "boatAccounts">>(),
  Layer.satisfiesErrorType<never>(),
);
