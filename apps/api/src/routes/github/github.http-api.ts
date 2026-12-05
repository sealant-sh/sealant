import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import {
  handleWebhook,
  importInstallation,
  listInstallationRepositories,
  listInstallations,
  syncInstallation,
} from "./github.module.js";

export const GitHubHandlers = HttpApiBuilder.group(ControlPlaneAPI, "github", (handlers) => {
  return handlers
    .handle("listInstallations", ({ query }) => listInstallations(query))
    .handle("listInstallationRepositories", ({ params, query }) =>
      listInstallationRepositories({
        installationId: params.installationId,
        query,
      }),
    )
    .handle("syncInstallation", ({ params, query }) =>
      syncInstallation({
        installationId: params.installationId,
        query,
      }),
    )
    .handle("importInstallation", ({ payload }) => importInstallation(payload))
    .handle("handleWebhook", ({ headers, payload }) =>
      handleWebhook({
        ...(headers["x-github-delivery"] === undefined
          ? {}
          : { deliveryIdHeader: headers["x-github-delivery"] }),
        ...(headers["x-github-event"] === undefined
          ? {}
          : { eventTypeHeader: headers["x-github-event"] }),
        ...(headers["x-hub-signature-256"] === undefined
          ? {}
          : { signatureHeader: headers["x-hub-signature-256"] }),
        payloadText: payload,
      }),
    );
}).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "github">>(),
  Layer.satisfiesErrorType<never>(),
);
