import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  archiveSshKey,
  createSshKey,
  listSshKeys,
  resolveSshPrincipal,
} from "./ssh-keys.module.js";

export const SshKeysHandlers = HttpApiBuilder.group(ControlPlaneAPI, "sshKeys", (handlers) => {
  return handlers
    .handle("createSshKey", ({ payload }) => createSshKey({ payload }))
    .handle("listSshKeys", ({ query }) => listSshKeys({ ownerUserId: query.ownerUserId }))
    .handle("archiveSshKey", ({ params, query }) =>
      archiveSshKey({
        sshKeyId: params.sshKeyId,
        ownerUserId: query.ownerUserId,
      }),
    )
    .handle("resolveSshPrincipal", ({ payload, headers }) =>
      resolveSshPrincipal({
        payload,
        headers,
      }),
    );
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "sshKeys">>(),
  Layer.satisfiesErrorType<never>(),
);
