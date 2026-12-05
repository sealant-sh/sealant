import { ControlPlaneAPI } from "@sealant/api-contracts";
import { Layer } from "effect";
import { HttpApiBuilder, type HttpApiGroup } from "effect/http-api";

import { listWorkspaceRuntimes } from "../../services/runtime-support.js";
import {
  listWorkspaceCredentials,
  pruneWorkspaceCredentials,
  putWorkspaceCredentials,
  releaseWorkspaceCredentials,
} from "./workspace-credentials.js";
import { applyWorkspaceDotfiles } from "./workspace-dotfiles.js";
import {
  applyWorkspaceNetworkPolicy,
  getWorkspaceNetworkPolicy,
  revokeWorkspaceAccess,
} from "./workspace-network-policy.js";
import {
  inspectWorkspaceImage,
  bindWorkspace,
  cancelWorkspaceCreate,
  createWorkspace,
  execWorkspace,
  execWorkspaceInRequest,
  expireWorkspace,
  flushWorkspaceCapture,
  getWorkspace,
  getWorkspaceCaptureStatus,
  getWorkspaceCreate,
  getWorkspaceSshTarget,
  listWorkspaceAttempts,
  listWorkspaceEvents,
  listWorkspaces,
  renameWorkspace,
  clearWorkspaceSshUser,
  replanWorkspaceCapture,
  recoverWorkspace,
  restartWorkspace,
  stopWorkspace,
} from "./workspaces.module.js";

export const WorkspacesHandlers = HttpApiBuilder.group(
  ControlPlaneAPI,
  "workspaces",
  (handlers) => {
    return handlers
      .handle("pruneWorkspaceCredentials", ({ params, payload }) =>
        pruneWorkspaceCredentials({ workspaceId: params.workspaceId, payload }),
      )
      .handle("createWorkspace", ({ headers, payload }) =>
        createWorkspace({
          headers,
          payload,
        }),
      )
      .handle("getWorkspaceCreate", ({ params, query }) =>
        getWorkspaceCreate({
          idempotencyKey: params.idempotencyKey,
          ownerUserId: query.ownerUserId,
        }),
      )
      .handle("cancelWorkspaceCreate", ({ params, payload }) =>
        cancelWorkspaceCreate({
          idempotencyKey: params.idempotencyKey,
          payload,
        }),
      )
      .handle("execWorkspace", ({ params, payload }) =>
        execWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("execWorkspaceAsUser", ({ params, payload }) =>
        execWorkspace({
          workspaceId: params.workspaceId,
          payload,
          asUser: true,
        }),
      )
      .handle("execWorkspaceSync", ({ params, payload }) =>
        execWorkspaceInRequest({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("execWorkspaceSyncAsUser", ({ params, payload }) =>
        execWorkspaceInRequest({
          workspaceId: params.workspaceId,
          payload,
          asUser: true,
        }),
      )
      .handle("applyWorkspaceDotfiles", ({ params, payload }) =>
        applyWorkspaceDotfiles({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("bindWorkspace", ({ params, payload }) =>
        bindWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("flushWorkspaceCapture", ({ params, payload }) =>
        flushWorkspaceCapture({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("getWorkspaceCaptureStatus", ({ params, query }) =>
        getWorkspaceCaptureStatus({
          workspaceId: params.workspaceId,
          query,
        }),
      )
      .handle("replanWorkspaceCapture", ({ params, payload }) =>
        replanWorkspaceCapture({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("stopWorkspace", ({ params, payload }) =>
        stopWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("recoverWorkspace", ({ params, payload }) =>
        recoverWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("restartWorkspace", ({ params, payload }) =>
        restartWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("applyWorkspaceNetworkPolicy", ({ params, payload }) =>
        applyWorkspaceNetworkPolicy({ workspaceId: params.workspaceId, payload }),
      )
      .handle("revokeWorkspaceAccess", ({ params, payload }) =>
        revokeWorkspaceAccess({ workspaceId: params.workspaceId, payload }),
      )
      .handle("getWorkspaceNetworkPolicy", ({ params, query }) =>
        getWorkspaceNetworkPolicy({ workspaceId: params.workspaceId, query }),
      )
      .handle("inspectWorkspaceImage", ({ payload }) => inspectWorkspaceImage({ payload }))
      .handle("listWorkspaceRuntimes", () => listWorkspaceRuntimes)
      .handle("putWorkspaceCredentials", ({ params, payload }) =>
        putWorkspaceCredentials({ workspaceId: params.workspaceId, payload }),
      )
      .handle("releaseWorkspaceCredentials", ({ params, query }) =>
        releaseWorkspaceCredentials({ workspaceId: params.workspaceId, query }),
      )
      .handle("listWorkspaceCredentials", ({ params, query }) =>
        listWorkspaceCredentials({ workspaceId: params.workspaceId, query }),
      )
      .handle("expireWorkspace", ({ params, payload }) =>
        expireWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("renameWorkspace", ({ params, payload }) =>
        renameWorkspace({
          workspaceId: params.workspaceId,
          payload,
        }),
      )
      .handle("clearWorkspaceSshUser", ({ params, query }) =>
        clearWorkspaceSshUser({
          workspaceId: params.workspaceId,
          query,
        }),
      )
      .handle("listWorkspaces", ({ query }) => listWorkspaces(query))
      .handle("getWorkspace", ({ params, query }) =>
        getWorkspace(params.workspaceId, query.ownerUserId),
      )
      .handle("listWorkspaceAttempts", ({ params, query }) =>
        listWorkspaceAttempts({
          workspaceId: params.workspaceId,
          query,
        }),
      )
      .handle("listWorkspaceEvents", ({ params, query }) =>
        listWorkspaceEvents({
          workspaceId: params.workspaceId,
          query,
        }),
      )
      .handle("getWorkspaceSshTarget", ({ params, headers }) =>
        getWorkspaceSshTarget({
          workspaceId: params.workspaceId,
          headers,
        }),
      );
  },
).pipe(
  // Its requirements are the request services the root provides once (`RequestServices`).
  Layer.satisfiesSuccessType<HttpApiGroup.Service<"sealantControlPlaneApi", "workspaces">>(),
  Layer.satisfiesErrorType<never>(),
);
