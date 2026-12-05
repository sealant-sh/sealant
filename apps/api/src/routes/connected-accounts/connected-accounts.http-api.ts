import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  archiveConnectedAccount,
  createConnectedAccount,
  listConnectedAccounts,
  markConnectedAccountInvalid,
  chooseDefaultConnectedAccount,
} from "./connected-accounts.module.js";

export const ConnectedAccountsHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "connectedAccounts",
  (handlers) => {
    return handlers
      .handle("createConnectedAccount", ({ payload }) => createConnectedAccount({ payload }))
      .handle("listConnectedAccounts", ({ query }) =>
        listConnectedAccounts({ ownerUserId: query.ownerUserId }),
      )
      .handle("archiveConnectedAccount", ({ params, query }) =>
        archiveConnectedAccount({
          connectedAccountId: params.connectedAccountId,
          ownerUserId: query.ownerUserId,
        }),
      )
      .handle("markConnectedAccountInvalid", ({ params, payload }) =>
        markConnectedAccountInvalid({
          connectedAccountId: params.connectedAccountId,
          ownerUserId: payload.ownerUserId,
          ...(payload.revision === undefined ? {} : { revision: payload.revision }),
        }),
      )
      .handle("setConnectedAccountDefault", ({ params, payload }) =>
        chooseDefaultConnectedAccount({
          ownerUserId: payload.ownerUserId,
          provider: params.provider,
          connectedAccountId: payload.connectedAccountId,
        }),
      );
  },
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "connectedAccounts">>(),
  Layer.satisfiesErrorType<never>(),
);
