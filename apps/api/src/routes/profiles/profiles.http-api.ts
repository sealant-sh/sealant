import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  listProfileCredentialBindings,
  listProfiles,
  setProfileCredentialBinding,
} from "./profiles.module.js";

export const ProfilesHandlers = HttpApiBuilder.group(ControlPlaneAPI, "profiles", (handlers) => {
  return handlers
    .handle("listProfiles", ({ query }) => listProfiles({ ownerUserId: query.ownerUserId }))
    .handle("listProfileCredentialBindings", ({ params, query }) =>
      listProfileCredentialBindings({
        profileId: params.profileId,
        ownerUserId: query.ownerUserId,
      }),
    )
    .handle("setProfileCredentialBinding", ({ params, payload }) =>
      setProfileCredentialBinding({
        profileId: params.profileId,
        payload,
      }),
    );
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "profiles">>(),
  Layer.satisfiesErrorType<never>(),
);
