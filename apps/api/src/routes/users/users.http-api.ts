import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { bindUserPerson, ensureUser, getUser } from "./users.module.js";

export const UsersHandlers = HttpApiBuilder.group(ControlPlaneAPI, "users", (handlers) => {
  return handlers
    .handle("ensureUser", ({ payload }) => ensureUser(payload))
    .handle("bindUserPerson", ({ params, payload }) => bindUserPerson(params.userId, payload))
    .handle("getUser", ({ params }) => getUser(params.userId));
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "users">>(),
  Layer.satisfiesErrorType<never>(),
);
