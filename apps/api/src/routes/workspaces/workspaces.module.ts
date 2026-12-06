/**
 * The workspace route handlers, one module per concern; `workspaces.http-api.ts` serves them. This
 * barrel keeps the handlers' one import path.
 */
export { failInternal, requireOwnedWorkspace, withInternalError } from "./workspaces.shared.js";
export {
  loadRecordedSpec,
  parseWorkspaceSpec,
  resolveWorkspaceCredentialRefs,
  sealBrokeredSecretValues,
} from "./workspaces.validation.js";
export { createWorkspace, hostRevocationRefusal, runsEgressProxy } from "./workspaces.create.js";
export {
  clearWorkspaceSshUser,
  getWorkspace,
  getWorkspaceSshTarget,
  listWorkspaceAttempts,
  listWorkspaceEvents,
  listWorkspaces,
  mapWorkspaceCaptureDrain,
  renameWorkspace,
} from "./workspaces.reads.js";
export { bindWorkspace, execWorkspace, execWorkspaceInRequest } from "./workspaces.exec.js";
export {
  flushWorkspaceCapture,
  getWorkspaceCaptureStatus,
  replanWorkspaceCapture,
} from "./workspaces.capture.js";
export {
  attestationCoversLaunch,
  cancelWorkspaceCreate,
  expireWorkspace,
  getWorkspaceCreate,
  inspectWorkspaceImage,
  recoverWorkspace,
  restartWorkspace,
  stopWorkspace,
} from "./workspaces.lifecycle.js";
