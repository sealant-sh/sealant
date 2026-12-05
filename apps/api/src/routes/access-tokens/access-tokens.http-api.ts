import { ControlPlaneAPI } from "@sealant/api-contracts";
import { HttpApiBuilder } from "effect/http-api";

import { createAccessToken, listAccessTokens, revokeAccessToken } from "./access-tokens.module.js";

export const AccessTokensHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "accessTokens",
  (handlers) => {
    return handlers
      .handle("createAccessToken", ({ payload }) => createAccessToken(payload))
      .handle("listAccessTokens", ({ query }) => listAccessTokens(query.ownerUserId))
      .handle("revokeAccessToken", ({ params, payload }) =>
        revokeAccessToken({ tokenId: params.tokenId, ownerUserId: payload.ownerUserId }),
      );
  },
);
