/**
 * What the control plane says it can do (its index, `features`), read once per client and kept a
 * few minutes, so a client feature-detects instead of reading a version (a self-built control
 * plane reports `0.0.0`). A control plane from before a feature does not name it: `false`.
 */
import type { SystemIndexResponse } from "@sealant/api-contracts";

import { getIndexOp } from "../effect/operations.js";
import { SealantError } from "../errors.js";
import type { SdkContext } from "../facade/context.js";
import type { SealantFeatures } from "../types.js";
import { elapsed } from "./clock.js";

/** How long an answer is kept: an upgraded control plane is noticed within this. */
const ANSWER_TTL_MS = 5 * 60_000;
/** How long a failed read is kept before it is tried again. */
const FAILURE_TTL_MS = 15_000;

const answers = new WeakMap<
  SdkContext["runtime"],
  { readonly features: Promise<SealantFeatures>; expiresAt: number }
>();

/** The index's `features` as the SDK reports them: every flag named, absent ones `false`. */
export const toFeatures = (index: SystemIndexResponse): SealantFeatures => {
  const features = index.features;
  return {
    // Only the as-user routes' flag: `processUser` is the flag SDKs from before them read, and
    // this control plane reports it false (see `features.processUser` in the contract).
    processUserRoutes: features?.processUserRoutes === true,
    dotfilesApply: features?.dotfilesApply === true,
    credentialsPartialPut: features?.credentialsPartialPut === true,
    credentialsPiOpencode: features?.credentialsPiOpencode === true,
    captureOwnerMap: features?.captureOwnerMap === true,
    workspaceSshUser: features?.workspaceSshUser === true,
    personBinding: features?.personBinding === true,
    sshKeyRemovalEndsConnections: features?.sshKeyRemovalEndsConnections === true,
    credentialPlacements: features?.credentialPlacements === true,
    connectedAccountDefaults: features?.connectedAccountDefaults === true,
    connectedAccountLoginClass: features?.connectedAccountLoginClass === true,
    kubernetesPersonLayout: features?.kubernetesPersonLayout === true,
    connectedAccountApiKeys: features?.connectedAccountApiKeys === true,
    connectedAccountEndpoints: features?.connectedAccountEndpoints === true,
    inferenceAllowedLogin: features?.inferenceAllowedLogin === true,
    inferenceAntigravity: features?.inferenceAntigravity === true,
  };
};

/**
 * The control plane's features, from this client's kept answer or a fresh read. Rejects when the
 * index could not be read; the failure is kept briefly, then the index is asked again.
 */
export const readFeatures = (ctx: SdkContext): Promise<SealantFeatures> => {
  const now = elapsed();
  const cached = answers.get(ctx.runtime);
  if (cached !== undefined && cached.expiresAt > now) return cached.features;
  const fresh = {
    expiresAt: now + ANSWER_TTL_MS,
    features: ctx.runtime.run(getIndexOp()).then(toFeatures, (error: unknown) => {
      // Not known: this read fails, and the index is asked again soon, not for the client's life.
      fresh.expiresAt = elapsed() + FAILURE_TTL_MS;
      throw error;
    }),
  };
  answers.set(ctx.runtime, fresh);
  return fresh.features;
};

export const requireConnectedAccountDefaults = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.connectedAccountDefaults,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      "This control plane cannot choose a default connected account or target one by id (it does not report the feature, or could not be asked); nothing was sent.",
      { code: "connected-account-defaults-unsupported" },
    );
  }
};

export const requireConnectedAccountLoginClass = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.connectedAccountLoginClass,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      "This control plane cannot check a connect's login class (it does not report the feature, or could not be asked), and would store the secret whatever it is; nothing was sent.",
      { code: "connected-account-login-class-unsupported" },
    );
  }
};

export const requireConnectedAccountEndpoints = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.connectedAccountEndpoints,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      "This control plane cannot keep an endpoint with a key (it does not report the feature, or could not be asked), and would send the key's requests to the provider; nothing was sent.",
      { code: "connected-account-endpoints-unsupported" },
    );
  }
};

export const requireCredentialPlacements = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.credentialPlacements,
    () => false,
  );
  if (!supported)
    throw new SealantError(
      "This control plane cannot protect live credential placements or prune them; nothing was sent.",
      { code: "credential-placements-unsupported" },
    );
};

export const requireInferenceAllowedLogin = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.inferenceAllowedLogin,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      "This control plane cannot limit inference to a subscription (it does not report the feature, or could not be asked), and would run on a key; nothing was sent.",
      { code: "inference-allowed-login-unsupported" },
    );
  }
};

export const requireInferenceAntigravity = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.inferenceAntigravity,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      "This control plane cannot run inference on an Antigravity account (it does not report the feature, or could not be asked), and would ignore the selection; nothing was sent.",
      { code: "inference-antigravity-unsupported" },
    );
  }
};
