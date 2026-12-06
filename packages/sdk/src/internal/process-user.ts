/**
 * A process is asked to run as a Linux user only of a control plane that reports the as-user
 * routes (`features.processUserRoutes`), and only on them: a control plane from before them answers
 * `404` there, never runs the process as the workspace's own user. `features.processUser`, the flag
 * older SDKs read, is never consulted. The answer is read once per client (`readFeatures`).
 * Whether the workspace itself can is decided by the control plane, which asks the workspace's
 * sealantd and refuses (`409`, `user-unsupported`) where it cannot.
 */
import { SealantError } from "../errors.js";
import type { SdkContext } from "../facade/context.js";
import { readFeatures } from "./features.js";

/**
 * A workspace's SSH user is asked only of a control plane that reports it takes one
 * (`features.workspaceSshUser`): an older one ignores `sshAsOwner` on a create and its gateway
 * would run the sessions as root.
 */
export const requireSshUser = async (ctx: SdkContext): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.workspaceSshUser,
    () => false,
  );
  if (!supported) throw sshUserUnsupported();
};

/** What a create with `sshAsOwner` fails with on a control plane that does not take one. */
export const sshUserUnsupported = (): SealantError =>
  new SealantError(
    "This control plane cannot run SSH sessions as the owner's Linux user (it does not report the feature, or could not be asked); nothing was sent.",
    { code: "ssh-user-unsupported" },
  );

export const requireProcessUser = async (ctx: SdkContext, user: string): Promise<void> => {
  const supported = await readFeatures(ctx).then(
    (features) => features.processUserRoutes,
    () => false,
  );
  if (!supported) {
    throw new SealantError(
      `This control plane cannot start a process as the Linux user '${user}' (it does not report the feature, or could not be asked); nothing was sent.`,
      { code: "user-unsupported" },
    );
  }
};
