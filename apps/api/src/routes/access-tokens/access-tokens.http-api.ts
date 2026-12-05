import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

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
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "accessTokens">>(),
  Layer.satisfiesErrorType<never>(),
);
