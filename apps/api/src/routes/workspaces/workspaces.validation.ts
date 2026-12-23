/** A workspace spec as a request gives it: parsed, checked, and its sources, mounts, secrets and credentials resolved. */
import { posix } from "node:path";

import {
  type BrokeredSecret,
  brokeredSecretValuesProblems,
  WorkspaceBadRequestError,
  WorkspaceConflictError,
  WorkspaceForbiddenError,
  WorkspaceInternalServerError,
  WorkspaceNotFoundError,
  WorkspaceServiceUnavailableError,
  type CreateWorkspaceRequest,
  type GitHubWorkspaceSourceSelection,
} from "@sealant/api-contracts";
import { CAPTURE_OWNER_MAP_ENV } from "@sealant/api-contracts/capture-owner-map";
import {
  CAPTURE_TOKEN_SECRET_ENV_NAME,
  formatWorkspaceEnvIssue,
  parseWorkspaceSecretEnv,
} from "@sealant/api-contracts/workspace-environment";
import {
  claudeApiKeyUnsupported,
  connectedAccountProviders,
  createConnectedAccountRef,
  CredentialCipher,
  endpointKeyUnsupported,
  parseStoredCredential,
} from "@sealant/credentials";
import {
  GitHubInstallationRepo,
  GitHubInstallationRepositoryCacheRepo,
  ProfileRepo,
  WorkspaceAttemptRepo,
  WorkspaceBuildJobRepo,
  type ConnectedAccount,
  ConnectedAccountBindingRepo,
} from "@sealant/db";
import {
  GitHubSourceIntegrationService,
  createGitHubInstallationRepositoryAuthRef,
} from "@sealant/source-integrations";
import {
  newWorkspaceSchema,
  workspaceDotfilesArchiveSchema,
  type NewWorkspace,
} from "@sealant/validators";
import { schemaIssues } from "@sealant/validators/schema";
import { homePathProblem, bindRootMountPath, sealBrokeredValues } from "@sealant/workspaces";
import { Effect, Result, Schema, type Types } from "effect";

import { revealed } from "../../config/secrets.js";
import { ApiEnv, type ApiSettings } from "../../config/service.js";
import { resolveSelectedConnectedAccount } from "./connected-account-selection.js";
import {
  captureDestinationRefusal,
  gitHubWebHostOf,
  parseAllowedCaptureOrigins,
} from "./credential-destinations.js";
import { gitHubUnavailableMessage, withInternalError } from "./workspaces.shared.js";

/** The spec, parsed and checked against this API's default runtime. */
export const parseWorkspaceSpec = (spec: unknown) =>
  Effect.flatMap(ApiEnv, (env) => parseWorkspaceSpecFor(env, spec));

const parseWorkspaceSpecFor = (env: ApiSettings, spec: unknown) => {
  const parsed = Schema.decodeUnknownResult(newWorkspaceSchema)(spec);

  if (Result.isFailure(parsed)) {
    const firstIssue = schemaIssues(parsed.failure)[0]?.message;
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: firstIssue ?? "Workspace spec is invalid.",
      }),
    );
  }

  // A launch's logins go into its credentialsHome (§6d): the same rules as any home, on a runtime
  // that can write them there (not Cloudflare, whose bridge writes at $HOME only).
  const credentialsHome = parsed.success.runtime.credentialsHome;
  const family =
    parsed.success.target.runtime.family === "auto"
      ? env.DEFAULT_RUNTIME_ADAPTER
      : parsed.success.target.runtime.family;
  if (credentialsHome !== undefined && family === "cloudflare") {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message:
          "credentialsHome is not available on the Cloudflare runtime: its bridge writes logins at $HOME only.",
      }),
    );
  }
  // An owner map makes the executor a per-person one; only the capture source states it, and only
  // where an image can report that its daemon applies it: not Cloudflare's sandboxes.
  const source = parsed.success.sources.workspace;
  if (source.kind === "capture" && source.ownerMap !== undefined && family === "cloudflare") {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message:
          "source.ownerMap is not available on the Cloudflare runtime: its sandboxes record no per-person capability.",
      }),
    );
  }
  if (Object.hasOwn(parsed.success.runtime.env, CAPTURE_OWNER_MAP_ENV)) {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: `runtime.env may not name ${CAPTURE_OWNER_MAP_ENV}: the owner map is source.ownerMap on a capture source.`,
      }),
    );
  }
  const homeProblem =
    credentialsHome === undefined ? undefined : homePathProblem(credentialsHome.path);
  if (credentialsHome !== undefined && homeProblem !== undefined) {
    return Effect.fail(
      new WorkspaceBadRequestError({
        message: `credentialsHome '${credentialsHome.path}': ${homeProblem}`,
      }),
    );
  }

  return Effect.succeed(parsed.success);
};

/**
 * The spec as the attempt snapshot records it. The snapshot backs the stop path and the workspace
 * detail view; the dotfiles archive payloads (multi-MB base64 of the caller's shell configs)
 * belong only in the build job payload the worker consumes, not in the durable, API-visible
 * snapshot.
 */
export const snapshotSpecOf = (spec: NewWorkspace): NewWorkspace =>
  spec.runtime.dotfilesArchives.length === 0
    ? spec
    : { ...spec, runtime: { ...spec.runtime, dotfilesArchives: [] } };

const recordedDotfilesArchivesSchema = Schema.Struct({
  runtime: Schema.Struct({
    dotfilesArchives: Schema.Array(workspaceDotfilesArchiveSchema).pipe(
      Schema.withDecodingDefault(Effect.succeed([])),
    ),
  }).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

/**
 * The dotfiles archives a previous launch carried, read from its build job payload: the one
 * place they are kept (see `snapshotSpecOf`). Only this field is read, so an unrelated change to
 * the spec schema since that launch cannot cost a relaunch its dotfiles.
 */
export const recordedDotfilesArchives = (workspaceId: string, jobPayload: unknown) => {
  const parsed = Schema.decodeUnknownResult(recordedDotfilesArchivesSchema)(jobPayload);
  if (Result.isFailure(parsed)) {
    return Effect.fail(
      new WorkspaceConflictError({
        message: `Workspace ${workspaceId} cannot be restarted: the dotfiles archives its last launch recorded do not parse (${schemaIssues(parsed.failure)[0]?.message ?? "invalid"}).`,
      }),
    );
  }
  return Effect.succeed(parsed.success.runtime.dotfilesArchives);
};

/**
 * A capture source's session channel must be a destination this install hands a session token
 * to: an approved origin when the operator pinned any, and a transport the daemon will dial.
 */
export const validateCaptureDestination = (spec: NewWorkspace) =>
  Effect.gen(function* () {
    const env = yield* ApiEnv;
    const source = spec.sources.workspace;
    if (source.kind !== "capture") return;
    const allowedOrigins = parseAllowedCaptureOrigins(env.SEALANT_CAPTURE_ALLOWED_ENDPOINTS);
    if (allowedOrigins === null) {
      return yield* new WorkspaceInternalServerError({
        message:
          "SEALANT_CAPTURE_ALLOWED_ENDPOINTS must be comma-separated http(s) origins with no path.",
      });
    }
    if (source.transport !== undefined && env.DEFAULT_RUNTIME_ADAPTER === "cloudflare") {
      // The adapter refuses it at launch, after the token is sealed and an image is built.
      return yield* new WorkspaceBadRequestError({
        message:
          "The cloudflare runtime dials the capture channel over https with the public roots; source.transport is not supported.",
      });
    }
    const refusal = captureDestinationRefusal({
      endpoint: source.endpoint,
      plaintext: source.transport?.plaintext === true,
      allowedOrigins,
      refusePlaintext: env.SEALANT_CAPTURE_REFUSE_PLAINTEXT,
    });
    if (refusal !== null) {
      return yield* new WorkspaceForbiddenError({ message: refusal });
    }
  });

/**
 * The capture source's session credential (sealantd ADR-0015) is the one secret the create request
 * carries outside `secretEnv`: required exactly when the workspace source is `capture`, and sealed
 * into the same channel under its platform-owned name. Pairing is enforced here so a token can
 * never be sealed for a source that would not consume it, and a capture source never launches
 * without one (the daemon would fail boot with no channel credential, late and unreadable).
 */
export const resolveCaptureSecretEnv = (input: {
  readonly spec: NewWorkspace;
  readonly captureToken: string | undefined;
}) =>
  Effect.gen(function* () {
    const isCapture = input.spec.sources.workspace.kind === "capture";
    if (isCapture && input.captureToken === undefined) {
      return yield* new WorkspaceBadRequestError({
        message:
          "A capture-sourced workspace needs `captureToken`: the session credential the daemon registers with.",
      });
    }
    if (!isCapture && input.captureToken !== undefined) {
      return yield* new WorkspaceBadRequestError({
        message: "`captureToken` applies only to a capture workspace source.",
      });
    }
    return input.captureToken === undefined
      ? {}
      : { [CAPTURE_TOKEN_SECRET_ENV_NAME]: input.captureToken };
  });

/**
 * Validate and seal the create-request `secretEnv` (the transient secret channel) together with
 * the platform-owned entries the control plane adds beside it. Rejections carry the policy's
 * value-free wording; nothing to seal yields undefined. Sealing uses the same credential cipher
 * as connected accounts, so the row is unreadable without the install's key.
 */
export const sealSecretEnv = (
  secretEnv: Readonly<Record<string, string>> | undefined,
  platformSecretEnv: Readonly<Record<string, string>>,
) =>
  Effect.gen(function* () {
    let callerEnv: Readonly<Record<string, string>> = {};
    if (secretEnv !== undefined && Object.keys(secretEnv).length > 0) {
      const parsed = parseWorkspaceSecretEnv(secretEnv);
      if (!parsed.ok) {
        return yield* new WorkspaceBadRequestError({
          message: `secretEnv was rejected: ${parsed.issues.map(formatWorkspaceEnvIssue).join("; ")}`,
        });
      }
      callerEnv = parsed.env;
    }
    const merged = { ...callerEnv, ...platformSecretEnv };
    if (Object.keys(merged).length === 0) {
      return undefined;
    }
    const cipher = yield* CredentialCipher;
    const sealed = yield* cipher.encrypt(JSON.stringify(merged)).pipe(
      Effect.mapError((error) =>
        // An install without the key holds a cipher that refuses to seal: say so now, rather
        // than let the worker fail the launch later with no way to open the row.
        error.operation === "configure"
          ? new WorkspaceServiceUnavailableError({
              message:
                "secretEnv and capture sources require SEALANT_CREDENTIALS_KEY to be configured.",
            })
          : new WorkspaceInternalServerError({
              message: `Could not seal secretEnv for launch: ${error.message}`,
            }),
      ),
    );
    return sealed.sealed;
  });

/**
 * Check the values a request sends for its brokered secrets and seal them for storage: one value
 * per `secretRef`, none unused (the shared `brokeredSecretValuesProblems`), sealed with the
 * credential key, which must be configured when there is anything to seal. No secrets yields
 * undefined. Refusals never echo a value.
 */
export const sealBrokeredSecretValues = Effect.fn("sealant.workspace.seal_secrets")(function* (
  brokeredSecrets: readonly BrokeredSecret[],
  values: Readonly<Record<string, string>>,
) {
  const env = yield* ApiEnv;
  const problems = brokeredSecretValuesProblems(brokeredSecrets, values);
  if (problems.length > 0) {
    return yield* new WorkspaceBadRequestError({ message: problems.join("; ") });
  }
  if (brokeredSecrets.length === 0) return undefined;
  if ((revealed(env.SEALANT_CREDENTIALS_KEY)?.trim() ?? "") === "") {
    return yield* new WorkspaceServiceUnavailableError({
      message: "Brokered secrets require SEALANT_CREDENTIALS_KEY to be configured.",
    });
  }
  const cipher = yield* CredentialCipher;
  return yield* sealBrokeredValues(cipher, values).pipe(
    Effect.mapError(
      (error) =>
        new WorkspaceInternalServerError({
          message: `Could not seal the brokered secret values: ${error.message}`,
        }),
    ),
  );
});

/**
 * A brokered secret's variable that `secretEnv` sets too would be ambiguous in the workspace,
 * whichever value won. The SDK refuses it with the same words.
 */
export const brokeredSecretEnvCollision = (
  brokeredSecrets: readonly BrokeredSecret[],
  secretEnv: Readonly<Record<string, string>> | undefined,
) => {
  const problems = brokeredSecrets.flatMap((secret) =>
    secretEnv !== undefined && Object.hasOwn(secretEnv, secret.name)
      ? [`brokeredSecrets \`${secret.secretId}\`: ${secret.name} is also set in secretEnv`]
      : [],
  );
  return problems.length === 0
    ? Effect.void
    : Effect.fail(new WorkspaceBadRequestError({ message: problems.join("; ") }));
};

export const parseRequestedPackageIds = (spec: NewWorkspace): string[] => {
  return spec.tooling.packages.map((pkg) => pkg.id);
};

const parseRequestedOsFamily = (
  spec: NewWorkspace,
): "auto" | "arch" | "fedora" | "nix" | "ubuntu" | "custom" => {
  return spec.target.os.family;
};

/**
 * A managed family needs a named target for its packages. The ids themselves are checked against
 * the catalog when the request arrives and stay catalog ids in the spec: the image planner maps
 * each one to its family's own names. Rewriting them here to one family's names (`python3`, `gh`)
 * handed the planner names the catalog does not know, and every nix, Fedora and Ubuntu image that
 * asked for `python` or `github-cli` failed to build (alpha, 2026-09-25).
 */
export const packageTargetRefusal = (spec: NewWorkspace): string | undefined =>
  parseRequestedPackageIds(spec).length > 0 && parseRequestedOsFamily(spec) === "auto"
    ? "Package validation requires an explicit target OS. Set spec.target.os.family to arch, fedora, nix, or ubuntu for this request."
    : undefined;

/** A copy of the spec this request may rewrite before it is stored. */
export type EditableSpec = Types.Mutable<NewWorkspace>;

const cloneSpecForSourceSelection = (spec: NewWorkspace): EditableSpec => {
  return structuredClone(spec);
};

const buildGitHubWorkspaceSource = (input: {
  /** `GITHUB_API_BASE_URL`: the web host the minted URL names. */
  readonly gitHubApiBaseUrl: string;
  readonly installationRepositoryId: string;
  readonly fullName: string;
  readonly ref: string;
}): NewWorkspace["sources"]["workspace"] => {
  return {
    kind: "git",
    provider: "github",
    // The same host `validateClientSuppliedAuthRefs` binds the ref to, so a rerun that resubmits
    // this minted spec passes on GitHub Enterprise Server as it does on github.com.
    url: `https://${gitHubWebHostOf(input.gitHubApiBaseUrl)}/${input.fullName}.git`,
    ref: input.ref,
    authRef: createGitHubInstallationRepositoryAuthRef(input.installationRepositoryId),
  };
};

const buildGitHubDotfilesInput = (input: {
  /** `GITHUB_API_BASE_URL`: the web host the minted URL names. */
  readonly gitHubApiBaseUrl: string;
  readonly installationRepositoryId: string;
  readonly fullName: string;
  readonly ref: string;
}): NewWorkspace["sources"]["inputs"][number] => {
  return {
    id: `dotfiles-${input.installationRepositoryId}`,
    kind: "git",
    purpose: "dotfiles",
    provider: "github",
    // The same host `validateClientSuppliedAuthRefs` binds the ref to, so a rerun that resubmits
    // this minted spec passes on GitHub Enterprise Server as it does on github.com.
    url: `https://${gitHubWebHostOf(input.gitHubApiBaseUrl)}/${input.fullName}.git`,
    ref: input.ref,
    authRef: createGitHubInstallationRepositoryAuthRef(input.installationRepositoryId),
  };
};

const upsertDotfilesSourceInput = (
  spec: NewWorkspace,
  dotfilesInput: ReturnType<typeof buildGitHubDotfilesInput>,
) => {
  const nextSpec: EditableSpec = structuredClone(spec);
  const nextInputs = nextSpec.sources.inputs
    .filter((input) => {
      return input.purpose !== "dotfiles";
    })
    .concat(dotfilesInput);

  nextSpec.sources = {
    ...nextSpec.sources,
    inputs: nextInputs,
  };

  return parseWorkspaceSpec(nextSpec);
};

// Mirrors the daemon's `is_proper_descendant`: component-boundary prefix, equality rejected —
// mounting an entire store root as a workspace is always a configuration error. Both sides are
// schema-guaranteed absolute + normalized (no "..", no "//", no trailing slash).
const isProperDescendant = (path: string, root: string): boolean =>
  path !== root && path.startsWith(`${root}/`);

// Container paths an extra mount must never shadow: the working directory (the reviewable work
// product lands there; docker would also create root-owned dirs inside the caller-owned primary
// mount) and the daemon's control-socket dir. Overlap in either direction is rejected.
const pathsOverlap = (a: string, b: string): boolean =>
  a === b || isProperDescendant(a, b) || isProperDescendant(b, a);

const SEALANTD_CONTROL_DIR = "/run/sealant";

/**
 * Mount policy gate — the primary mount source and the additional `sources.mounts` alike. Mounts
 * bind a caller-named HOST path into the container, which is an escalation surface — so every host
 * path must be a proper descendant of an operator-configured allowlist root
 * (`SEALANT_MOUNT_ALLOWED_STORE_ROOTS`, the same knob the in-container daemon re-enforces at boot
 * for the primary mount). No allowlist configured = every mount is rejected. Mirrors the
 * credentialRefs rule: the caller's spec is never trusted on its own. Extra mounts additionally
 * carry a caller-named CONTAINER path, checked here against the resolved working directory.
 * A capture harness home is executor-local rather than mounted, but it is checked here against the
 * working directory, daemon control directory, and extra mount targets. Only the parsed spec knows
 * the runtime defaults needed for those checks.
 */
export const validateWorkspaceMounts = (input: {
  readonly spec: NewWorkspace;
  readonly sourceSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    const source = input.spec.sources.workspace;
    const extraMounts = input.spec.sources.mounts;
    if (source.kind !== "git" && input.sourceSelection !== undefined) {
      return yield* new WorkspaceBadRequestError({
        message:
          "A mount-, standby- or capture-sourced workspace cannot also carry a GitHub source selection.",
      });
    }
    const workingDirectory = input.spec.runtime.workingDirectory;
    const normalizedWorkingDirectory = posix.normalize(workingDirectory).replace(/\/+$/, "") || "/";
    if (source.kind === "capture" && source.harnessHome !== undefined) {
      const harnessHome = source.harnessHome;
      if (pathsOverlap(harnessHome, normalizedWorkingDirectory)) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps the working directory (${workingDirectory}): ${harnessHome}`,
        });
      }
      if (pathsOverlap(harnessHome, SEALANTD_CONTROL_DIR)) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps the daemon control dir (${SEALANTD_CONTROL_DIR}): ${harnessHome}`,
        });
      }
      const overlappingMountTarget = extraMounts
        .flatMap((mount) =>
          mount.bindable
            ? [mount.mountPath, bindRootMountPath(mount.mountPath)]
            : [mount.mountPath],
        )
        .find((mountPath) => pathsOverlap(harnessHome, mountPath));
      if (overlappingMountTarget !== undefined) {
        return yield* new WorkspaceBadRequestError({
          message: `Capture harness home overlaps an extra mount target (${overlappingMountTarget}): ${harnessHome}`,
        });
      }
    }
    // A standby root (sealantd ADR-0014) is a caller-owned host directory like any mount: the same
    // allowlist applies, and the daemon re-checks it at boot. Git and capture sources name no host
    // path at all, so with no extra mounts there is nothing for the allowlist to gate.
    const hostPaths = [
      ...(source.kind === "mount" ? [source.hostPath] : []),
      ...(source.kind === "standby" ? [source.rootPath] : []),
      ...extraMounts.map((mount) => mount.hostPath),
    ];
    if (hostPaths.length === 0) {
      return;
    }
    const allowedRoots = (env.SEALANT_MOUNT_ALLOWED_STORE_ROOTS ?? "")
      .split(":")
      .map((root) => root.trim())
      .filter((root) => root.length > 0);
    if (allowedRoots.length === 0) {
      return yield* new WorkspaceForbiddenError({
        message:
          "Workspace mounts are not enabled on this install (set SEALANT_MOUNT_ALLOWED_STORE_ROOTS).",
      });
    }
    const invalidRoot = allowedRoots.find(
      (root) => !root.startsWith("/") || root.split("/").some((s) => s === "." || s === ".."),
    );
    if (invalidRoot !== undefined) {
      return yield* new WorkspaceInternalServerError({
        message: `SEALANT_MOUNT_ALLOWED_STORE_ROOTS contains an invalid root: ${invalidRoot}`,
      });
    }
    for (const hostPath of hostPaths) {
      if (!allowedRoots.some((root) => isProperDescendant(hostPath, root.replace(/\/+$/, "")))) {
        return yield* new WorkspaceForbiddenError({
          message: `Mount path is not a proper descendant of an allowed store root: ${hostPath}`,
        });
      }
    }
    const seenMountPaths = new Set<string>();
    for (const mount of extraMounts) {
      if (pathsOverlap(mount.mountPath, normalizedWorkingDirectory)) {
        return yield* new WorkspaceBadRequestError({
          message: `Extra mount path overlaps the working directory (${workingDirectory}): ${mount.mountPath}`,
        });
      }
      if (pathsOverlap(mount.mountPath, SEALANTD_CONTROL_DIR)) {
        return yield* new WorkspaceBadRequestError({
          message: `Extra mount path overlaps the daemon control dir (${SEALANTD_CONTROL_DIR}): ${mount.mountPath}`,
        });
      }
      if (seenMountPaths.has(mount.mountPath)) {
        return yield* new WorkspaceBadRequestError({
          message: `Duplicate extra mount path: ${mount.mountPath}`,
        });
      }
      seenMountPaths.add(mount.mountPath);
    }
  });
};

export const resolveGitHubSourceSelection = (input: {
  readonly ownerUserId: string;
  readonly spec: NewWorkspace;
  readonly sourceSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    if (input.sourceSelection === undefined) {
      return {
        spec: input.spec,
      };
    }

    const gitHubSourceIntegration = yield* GitHubSourceIntegrationService;
    if (!gitHubSourceIntegration.isConfigured()) {
      return yield* new WorkspaceServiceUnavailableError({ message: gitHubUnavailableMessage });
    }

    const gitHubInstallationRepository = yield* GitHubInstallationRepo;
    const gitHubInstallationRepositoryCacheRepository =
      yield* GitHubInstallationRepositoryCacheRepo;

    const installationRepositoryRecord = yield* withInternalError(
      gitHubInstallationRepositoryCacheRepository.getInstallationRepositoryById(
        input.sourceSelection.installationRepositoryId,
      ),
      "Failed to load GitHub installation repository.",
    );

    if (installationRepositoryRecord === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository not found: ${input.sourceSelection.installationRepositoryId}`,
      });
    }

    if (installationRepositoryRecord.removedAt !== null) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository ${input.sourceSelection.installationRepositoryId} is no longer available.`,
      });
    }

    if (installationRepositoryRecord.installationId !== input.sourceSelection.installationId) {
      return yield* new WorkspaceBadRequestError({
        message: "GitHub source selection did not match the selected installation.",
      });
    }

    const installation = yield* withInternalError(
      gitHubInstallationRepository.getInstallationById(input.sourceSelection.installationId),
      "Failed to load GitHub installation.",
    );

    if (installation === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation not found: ${input.sourceSelection.installationId}`,
      });
    }

    if (installation.status !== "active") {
      return yield* new WorkspaceForbiddenError({
        message: `GitHub installation ${installation.id} is not active.`,
      });
    }

    const hasGrant = yield* withInternalError(
      gitHubInstallationRepository.userHasInstallationGrant({
        installationId: installation.id,
        userId: input.ownerUserId,
      }),
      "Failed to verify GitHub installation access.",
    );

    if (!hasGrant) {
      return yield* new WorkspaceForbiddenError({
        message: `User ${input.ownerUserId} does not have access to GitHub installation ${installation.id}.`,
      });
    }

    const effectiveSpec = cloneSpecForSourceSelection(input.spec);
    const workspaceSource = buildGitHubWorkspaceSource({
      gitHubApiBaseUrl: env.GITHUB_API_BASE_URL,
      installationRepositoryId: installationRepositoryRecord.id,
      fullName: installationRepositoryRecord.fullName,
      ref: input.sourceSelection.ref ?? installationRepositoryRecord.defaultBranch,
    });

    effectiveSpec.sources = {
      ...effectiveSpec.sources,
      workspace: workspaceSource,
    };

    const parsedSpec = yield* parseWorkspaceSpec(effectiveSpec);

    return {
      repositoryId: installationRepositoryRecord.repositoryId,
      spec: parsedSpec,
    };
  });
};

export const resolveGitHubDotfilesSelection = (input: {
  readonly ownerUserId: string;
  readonly spec: NewWorkspace;
  readonly dotfilesSelection: GitHubWorkspaceSourceSelection | undefined;
}) => {
  return Effect.gen(function* () {
    const env = yield* ApiEnv;
    if (input.dotfilesSelection === undefined) {
      return {
        spec: input.spec,
      };
    }

    const gitHubSourceIntegration = yield* GitHubSourceIntegrationService;
    if (!gitHubSourceIntegration.isConfigured()) {
      return yield* new WorkspaceServiceUnavailableError({ message: gitHubUnavailableMessage });
    }

    const gitHubInstallationRepository = yield* GitHubInstallationRepo;
    const gitHubInstallationRepositoryCacheRepository =
      yield* GitHubInstallationRepositoryCacheRepo;

    const installationRepositoryRecord = yield* withInternalError(
      gitHubInstallationRepositoryCacheRepository.getInstallationRepositoryById(
        input.dotfilesSelection.installationRepositoryId,
      ),
      "Failed to load GitHub installation repository.",
    );

    if (installationRepositoryRecord === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository not found: ${input.dotfilesSelection.installationRepositoryId}`,
      });
    }

    if (installationRepositoryRecord.removedAt !== null) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation repository ${input.dotfilesSelection.installationRepositoryId} is no longer available.`,
      });
    }

    if (installationRepositoryRecord.installationId !== input.dotfilesSelection.installationId) {
      return yield* new WorkspaceBadRequestError({
        message: "Dotfiles GitHub selection did not match the selected installation.",
      });
    }

    const installation = yield* withInternalError(
      gitHubInstallationRepository.getInstallationById(input.dotfilesSelection.installationId),
      "Failed to load GitHub installation.",
    );

    if (installation === undefined) {
      return yield* new WorkspaceNotFoundError({
        message: `GitHub installation not found: ${input.dotfilesSelection.installationId}`,
      });
    }

    if (installation.status !== "active") {
      return yield* new WorkspaceForbiddenError({
        message: `GitHub installation ${installation.id} is not active.`,
      });
    }

    const hasGrant = yield* withInternalError(
      gitHubInstallationRepository.userHasInstallationGrant({
        installationId: installation.id,
        userId: input.ownerUserId,
      }),
      "Failed to verify GitHub installation access.",
    );

    if (!hasGrant) {
      return yield* new WorkspaceForbiddenError({
        message: `User ${input.ownerUserId} does not have access to GitHub installation ${installation.id}.`,
      });
    }

    const dotfilesInput = buildGitHubDotfilesInput({
      gitHubApiBaseUrl: env.GITHUB_API_BASE_URL,
      installationRepositoryId: installationRepositoryRecord.id,
      fullName: installationRepositoryRecord.fullName,
      ref: input.dotfilesSelection.ref ?? installationRepositoryRecord.defaultBranch,
    });

    const parsedSpec = yield* upsertDotfilesSourceInput(input.spec, dotfilesInput);

    return {
      spec: parsedSpec,
    };
  });
};

type WorkspaceCredentialRef = NewWorkspace["runtime"]["credentialRefs"][number];

/**
 * Whether a Claude account holds an API key, read from its payload. One that cannot be read is
 * left to the launch, which refuses it with its own words.
 */
/**
 * Why a launch cannot carry this account's login: a Claude API key, or a key whose requests go to
 * an endpoint, which a launch would write without it. `undefined` when it can.
 */
const launchRefusal = (account: ConnectedAccount) =>
  Effect.gen(function* () {
    if (account.provider === "github" || account.provider === "antigravity") return undefined;
    const cipher = yield* CredentialCipher;
    return yield* cipher.decrypt(account.encryptedPayload).pipe(
      Effect.flatMap((plaintext) =>
        Effect.try(() => {
          const [, payload] = parseStoredCredential(account.provider, plaintext);
          if (!("apiKey" in payload)) return undefined;
          if (account.provider === "claude") return claudeApiKeyUnsupported(account.name);
          return payload.baseUrl === undefined ? undefined : endpointKeyUnsupported(account.name);
        }),
      ),
      Effect.orElseSucceed(() => undefined),
    );
  });

/**
 * Resolve the connected-account selection into opaque blueprint `credentialRefs`
 * (`connected-account:<id>`). Explicit per-provider entries win over the profile's bindings.
 * Values starting with "cacc_" are account ids; anything else is a per-provider account name.
 * Nothing is placed here — the worker decrypts just before launch; a Claude or Codex account is
 * read only to refuse early a key a launch cannot carry.
 */
export const resolveWorkspaceCredentialRefs = Effect.fn(
  "sealant.workspace.resolve_credential_refs",
)(function* (input: {
  readonly ownerUserId: string;
  readonly credentials: CreateWorkspaceRequest["credentials"];
}) {
  const credentials = input.credentials;
  const refs: WorkspaceCredentialRef[] = [];

  if (credentials === undefined) {
    return refs;
  }

  const connectedAccountRepo = yield* ConnectedAccountBindingRepo;
  const profileBound = new Map<ConnectedAccount["provider"], ConnectedAccount>();

  if (credentials.profileId !== undefined) {
    const profileRepo = yield* ProfileRepo;

    const profile = yield* withInternalError(
      profileRepo.getProfileById(credentials.profileId),
      "Failed to load profile.",
    );

    // Uniform 404: unknown profile and someone else's profile look identical.
    if (profile === undefined || profile.ownerUserId !== input.ownerUserId) {
      return yield* new WorkspaceNotFoundError({
        message: `Profile not found: ${credentials.profileId}`,
      });
    }

    const bindings = yield* withInternalError(
      connectedAccountRepo.getBindingsForProfileWithAccounts(profile.id),
      "Failed to load profile credential bindings.",
    );

    for (const { binding, account } of bindings) {
      profileBound.set(binding.provider, account);
    }
  }

  for (const provider of connectedAccountProviders) {
    const explicit = credentials[provider];
    let account: ConnectedAccount | undefined;

    if (explicit === undefined) {
      const bound = profileBound.get(provider);

      // A binding pointing at an unusable account (archived, invalidated by a 401, or a key a
      // launch cannot carry) is effectively disconnected — skip it rather than fail every launch
      // that uses this profile (surfaces show it as "needs reconnect"). Only an explicitly-named
      // account hard-fails.
      if (
        bound === undefined ||
        bound.archivedAt !== null ||
        bound.status !== "active" ||
        (yield* launchRefusal(bound)) !== undefined
      ) {
        continue;
      }

      account = bound;
    } else {
      // Explicit selection: uniform 404 for an account the caller cannot name, 409 for a
      // broken one (shared with the credential switch).
      account = yield* resolveSelectedConnectedAccount({
        ownerUserId: input.ownerUserId,
        provider,
        selection: explicit,
      });
    }

    const refusal = explicit === undefined ? undefined : yield* launchRefusal(account);
    if (refusal !== undefined) {
      return yield* new WorkspaceConflictError({
        message: refusal,
        code: "connected-account-unsupported",
        provider,
      });
    }

    refs.push({ provider, ref: createConnectedAccountRef(account.id) });
  }

  return refs;
});

/** The spec a workspace last launched from: the attempt snapshot, else the build job's request. */
export const loadRecordedSpec = Effect.fn("sealant.workspace.load_spec")(function* (
  workspaceId: string,
  runId: string,
) {
  const workspaceAttempts = yield* WorkspaceAttemptRepo;
  const workspaceBuildJobs = yield* WorkspaceBuildJobRepo;
  const previousJob = yield* withInternalError(
    workspaceBuildJobs.getLatestJobByRunId(runId),
    "Failed to load the latest workspace build job.",
  );
  const snapshot = yield* withInternalError(
    workspaceAttempts.getAttemptSnapshotByRunId(runId),
    "Failed to load the workspace attempt snapshot.",
  );
  const specPayload =
    snapshot?.resolvedSpecPayload ?? snapshot?.userSpecPayload ?? previousJob?.requestPayload;
  if (specPayload === undefined) {
    return yield* new WorkspaceConflictError({
      message: `Workspace ${workspaceId} has no recorded spec.`,
    });
  }
  return yield* parseWorkspaceSpec(specPayload);
});
