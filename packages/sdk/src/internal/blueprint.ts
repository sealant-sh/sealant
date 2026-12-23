/**
 * Lowers the fluent `create({ repository, harness })` options into the existing
 * `createWorkspaceRequestSchema` the control plane accepts — entirely client-side, so the slice needs
 * no contract change. The public `repository` is the SOURCE git repo (it becomes
 * `spec.sources.workspace.url`); the contract's `repository`/`tag` name the create for the build
 * job's own records — the worker publishes the image under plan-keyed coordinates (one repository
 * per OS family, one tag per plan hash), so this name never reaches the registry — and
 * we derive. `customization.enableSealantd` is forced on (it bakes + launches the daemon the run path
 * connects to), the runtime target defaults to `auto`; an explicit selection requires that runtime. The
 * foreground is a keepalive so the workspace idles with the daemon up and the harness is exec'd on
 * demand by `run()` rather than launched at boot. `options.credentials`, if present, is lowered via
 * `mapWorkspaceCredentials` (see `./credentials.js`) and folded into `spec.credentials`; the control
 * plane resolves those account references server-side (never secret material over this path).
 */
import { randomUUID } from "node:crypto";

import {
  runtimeAdapterIds,
  toOciRepositoryComponent,
  type CreateWorkspaceRequest,
} from "@sealant/api-contracts";
import { captureOwnerMapProblems } from "@sealant/api-contracts/capture-owner-map";
import { controlScopeProblem } from "@sealant/api-contracts/control-scope";
import {
  formatWorkspaceEnvIssue,
  parseWorkspaceEnv,
  parseWorkspaceSecretEnv,
} from "@sealant/api-contracts/workspace-environment";
import { Predicate } from "effect";

import { SealantError } from "../errors.js";
import type { CreateOptions } from "../types.js";
import type { SealantInternalConfig } from "./config.js";
import { mapWorkspaceCredentials } from "./credentials.js";
import { parseTtlSeconds } from "./duration.js";
import { discoverLinkedWorktreeMetadataMount } from "./linked-worktree.js";
import { requireValidNetworkPolicy } from "./network-policy.js";

/** The image repository is an OCI name: the control plane refuses one outside the grammar. */
const sanitizeRepoSlug = (value: string): string => toOciRepositoryComponent(value, "repo");

export const toGitUrl = (repository: string): string => {
  if (/^(https?:\/\/|git@|ssh:\/\/)/.test(repository)) {
    return repository;
  }
  return `https://${repository}.git`;
};

export const buildCreateWorkspaceRequest = (
  options: CreateOptions,
  config: Pick<SealantInternalConfig, "hostLocal">,
) => {
  if (
    options.runtime !== undefined &&
    !runtimeAdapterIds.some((runtime) => runtime === options.runtime)
  ) {
    throw new SealantError("workspaces.create runtime must name a supported runtime family.", {
      code: "invalid_create_options",
    });
  }
  if (options.resources !== undefined && options.resources !== "none") {
    throw new SealantError(
      'workspaces.create `resources` is "none" (the workspace is never linked to project resources) or omitted.',
      { code: "invalid_create_options" },
    );
  }
  if (options.controlScope !== undefined) {
    const problem = controlScopeProblem(options.controlScope);
    if (problem !== undefined) {
      throw new SealantError(`workspaces.create \`controlScope\` ${problem}.`, {
        code: "invalid_create_options",
      });
    }
  }
  if (
    options.boatAccountId !== undefined &&
    options.runtime !== undefined &&
    options.runtime !== "boat"
  ) {
    throw new SealantError(
      "workspaces.create `boatAccountId` names a Boat account: it is only for a workspace on the Boat runtime.",
      { code: "invalid_create_options" },
    );
  }
  const normalizedNodeId = options.nodeId?.trim();
  if (
    options.nodeId !== undefined &&
    (normalizedNodeId === undefined || normalizedNodeId.length === 0)
  ) {
    throw new SealantError("workspaces.create `nodeId` must be a non-empty compute node id.", {
      code: "invalid_create_options",
    });
  }
  const runtimeFromOption =
    options.runtime === "docker" || options.runtime === "host-vm" ? options.runtime : undefined;
  if (
    normalizedNodeId !== undefined &&
    options.runtime !== undefined &&
    options.runtime !== "paired-node" &&
    runtimeFromOption === undefined
  ) {
    throw new SealantError(
      'workspaces.create `nodeId` targets a paired compute node: omit `runtime` or pass "docker", "host-vm", or "paired-node".',
      { code: "invalid_create_options" },
    );
  }
  if (options.nodeRuntime !== undefined && normalizedNodeId === undefined) {
    throw new SealantError(
      "workspaces.create `nodeRuntime` selects a runtime on a paired compute node and requires `nodeId`.",
      { code: "invalid_create_options" },
    );
  }
  if (
    normalizedNodeId !== undefined &&
    options.nodeRuntime !== undefined &&
    runtimeFromOption !== undefined &&
    options.nodeRuntime !== runtimeFromOption
  ) {
    throw new SealantError(
      `workspaces.create \`runtime: "${runtimeFromOption}"\` conflicts with \`nodeRuntime: "${options.nodeRuntime}"\`.`,
      { code: "invalid_create_options" },
    );
  }
  const normalizedNodeOrgId = options.nodeOrganizationId?.trim();
  if (
    normalizedNodeOrgId !== undefined &&
    normalizedNodeOrgId.length > 0 &&
    normalizedNodeId === undefined
  ) {
    throw new SealantError(
      "workspaces.create `nodeOrganizationId` targets an organization-scoped paired node and requires `nodeId`.",
      { code: "invalid_create_options" },
    );
  }
  const effectiveNodeRuntime =
    normalizedNodeId === undefined ? undefined : (options.nodeRuntime ?? runtimeFromOption);
  if (effectiveNodeRuntime === "docker" && options.networkPolicy?.requireVmIsolation === true) {
    throw new SealantError(
      'workspaces.create `networkPolicy.requireVmIsolation` cannot be combined with `runtime: "docker"` on a paired node; use `runtime: "host-vm"`.',
      { code: "invalid_create_options" },
    );
  }
  if ((options.repository === undefined) === (options.source === undefined)) {
    throw new SealantError(
      "workspaces.create requires exactly one of `repository` (a git remote to clone) or `source` (a caller-owned mount).",
      { code: "invalid_create_options" },
    );
  }
  if (options.source !== undefined && options.ref !== undefined) {
    throw new SealantError("`ref` applies only to `repository` sources, not mounts or captures.", {
      code: "invalid_create_options",
    });
  }
  if (options.source?.kind === "capture" && options.source.token.trim().length === 0) {
    throw new SealantError(
      "A capture source needs a non-empty `token`: the session credential the daemon registers with.",
      { code: "invalid_create_options" },
    );
  }
  // The owner map's checks are the control plane's, same module and words: refused here first.
  const ownerMapProblems =
    options.source?.kind === "capture" && options.source.ownerMap !== undefined
      ? captureOwnerMapProblems(options.source.ownerMap)
      : [];
  if (ownerMapProblems.length > 0) {
    throw new SealantError(
      `workspaces.create \`source.ownerMap\` was rejected: ${ownerMapProblems.join("; ")}`,
      { code: "invalid_create_options" },
    );
  }
  if (options.os !== undefined && options.baseImage !== undefined) {
    throw new SealantError(
      "workspaces.create accepts either `os` (a managed OS family) or `baseImage` (a custom base image reference), not both.",
      { code: "invalid_create_options" },
    );
  }
  if (options.baseImage !== undefined && options.dotfiles !== undefined) {
    throw new SealantError(
      "`dotfiles` is not supported with `baseImage`: custom bases guarantee only a POSIX shell, so the dotfiles managers are not provisioned.",
      { code: "invalid_create_options" },
    );
  }
  if (options.baseImage !== undefined && options.shell !== undefined && options.shell !== "bash") {
    throw new SealantError(
      "`shell` is not supported with `baseImage`: custom bases run /bin/sh and the login shell cannot be switched.",
      { code: "invalid_create_options" },
    );
  }
  if (
    options.dotfiles !== undefined &&
    options.dotfiles.repository === undefined &&
    (options.dotfiles.archives === undefined || options.dotfiles.archives.length === 0)
  ) {
    throw new SealantError(
      "`dotfiles` requires a `repository`, at least one entry in `archives`, or both.",
      { code: "invalid_create_options" },
    );
  }
  const sourceName =
    options.repository ??
    (options.source?.kind === "standby"
      ? options.source.rootPath
      : options.source?.kind === "capture"
        ? options.source.worktreeId
        : options.source?.path) ??
    "workspace";
  const tail =
    sourceName
      .split("/")
      .filter((s) => s.length > 0)
      .pop() ?? sourceName;
  const credentials = mapWorkspaceCredentials(options.credentials);
  const linkedWorktreeMount =
    options.source === undefined || options.source.kind !== "mount"
      ? null
      : discoverLinkedWorktreeMetadataMount(options.source.path);
  const explicitMounts = options.mounts ?? [];
  const existingMetadataMount =
    linkedWorktreeMount === null
      ? undefined
      : explicitMounts.find((mount) => mount.mountPath === linkedWorktreeMount.mountPath);
  if (
    linkedWorktreeMount !== null &&
    existingMetadataMount !== undefined &&
    (existingMetadataMount.hostPath !== linkedWorktreeMount.hostPath ||
      existingMetadataMount.readOnly !== false)
  ) {
    throw new SealantError(
      `Mount path ${linkedWorktreeMount.mountPath} is required for writable linked-worktree Git metadata and conflicts with an explicit mount.`,
      { code: "linked_worktree_mount_conflict" },
    );
  }
  const mounts = [
    ...explicitMounts,
    ...(linkedWorktreeMount === null || existingMetadataMount !== undefined
      ? []
      : [linkedWorktreeMount]),
  ];
  const toolingPackages = options.packages?.map((id) => ({ id })) ?? [];
  const dockerService = options.services?.docker === true;
  const tooling =
    toolingPackages.length === 0 && !dockerService
      ? undefined
      : {
          ...(toolingPackages.length === 0 ? {} : { packages: toolingPackages }),
          ...(dockerService ? { services: { docker: { enabled: true } } } : {}),
        };
  const dotfilesRepository = options.dotfiles?.repository;
  const dotfilesArchives = options.dotfiles?.archives ?? [];
  // Client-side rejection with the exact policy the control plane re-applies on parse: same
  // module, same messages, so a bad name fails here instead of as an opaque 400.
  const envResult = options.env === undefined ? undefined : parseWorkspaceEnv(options.env);
  if (envResult !== undefined && !envResult.ok) {
    throw new SealantError(
      `workspaces.create \`env\` was rejected: ${envResult.issues
        .map(formatWorkspaceEnvIssue)
        .join("; ")}`,
      { code: "invalid_workspace_env" },
    );
  }
  const userEnv = envResult === undefined ? undefined : envResult.env;
  requireValidNetworkPolicy("workspaces.create", {
    networkPolicy: options.networkPolicy,
    brokeredSecrets: options.brokeredSecrets,
    brokeredSecretValues: options.brokeredSecretValues,
    envNames: userEnv === undefined ? [] : Object.keys(userEnv),
    secretEnvNames: options.secretEnv === undefined ? [] : Object.keys(options.secretEnv),
  });
  const secretEnvResult =
    options.secretEnv === undefined ? undefined : parseWorkspaceSecretEnv(options.secretEnv);
  if (secretEnvResult !== undefined && !secretEnvResult.ok) {
    throw new SealantError(
      `workspaces.create \`secretEnv\` was rejected: ${secretEnvResult.issues
        .map(formatWorkspaceEnvIssue)
        .join("; ")}`,
      { code: "invalid_workspace_secret_env" },
    );
  }
  // Secrets ride the request TOP LEVEL, never the spec: the spec is the durable, API-visible
  // blueprint; the transient channel is a separate field the control plane seals until launch.
  const secretEnv =
    secretEnvResult === undefined || Object.keys(secretEnvResult.env).length === 0
      ? undefined
      : secretEnvResult.env;
  // One `runtime` object for every runtime-scoped field: two conditional `runtime:` spreads in the
  // spec literal would let the later one silently clobber the earlier.
  const runtime = {
    ...(dotfilesArchives.length === 0
      ? {}
      : {
          dotfilesArchives: dotfilesArchives.map((archive) => ({
            data: archive.data,
            ...(archive.manager === undefined ? {} : { manager: archive.manager }),
            ...(archive.target === undefined ? {} : { target: archive.target }),
            ...(archive.bootstrap === undefined ? {} : { bootstrap: archive.bootstrap }),
            ...(archive.bootstrapCommand === undefined
              ? {}
              : { bootstrapCommand: archive.bootstrapCommand }),
          })),
        }),
    ...(userEnv === undefined || Object.keys(userEnv).length === 0 ? {} : { userEnv }),
    ...(options.envFrom === undefined || options.envFrom.length === 0
      ? {}
      : { envFrom: options.envFrom.map(({ kind, name }) => ({ kind, name })) }),
    ...(options.kubernetes?.serviceAccountName === undefined
      ? {}
      : { kubernetes: { serviceAccountName: options.kubernetes.serviceAccountName } }),
    ...(options.network?.cloudMetadata === true ? { network: { cloudMetadata: true } } : {}),
    // Sent only when asked: absent is the control plane's default (the workspace may be linked).
    ...(options.resources === undefined ? {} : { resources: options.resources }),
    ...(options.boatAccountId === undefined ? {} : { boatAccountId: options.boatAccountId }),
    ...(normalizedNodeId === undefined ? {} : { nodeId: normalizedNodeId }),
    ...(effectiveNodeRuntime === undefined ? {} : { nodeRuntime: effectiveNodeRuntime }),
    ...(normalizedNodeOrgId === undefined || normalizedNodeOrgId.length === 0
      ? {}
      : { nodeOrganizationId: normalizedNodeOrgId }),
    // Sent only when it asks for a channel: absent is the control plane's default (none).
    ...(options.executorSockets?.capture === true || options.executorSockets?.session === true
      ? {
          executorSockets: {
            capture: options.executorSockets.capture === true,
            session: options.executorSockets.session === true,
          },
        }
      : {}),
    ...(options.credentialsHome === undefined
      ? {}
      : {
          credentialsHome: {
            path: options.credentialsHome.path,
            uid: options.credentialsHome.uid,
            gid: options.credentialsHome.gid,
          },
        }),
  };
  const spec = {
    version: "1",
    sources: {
      workspace:
        options.repository !== undefined
          ? {
              kind: "git",
              provider: "generic",
              url: toGitUrl(options.repository),
              // Omitted ref = the repository's default branch, resolved by the clone itself.
              ...(options.ref === undefined ? {} : { ref: options.ref }),
            }
          : options.source?.kind === "standby"
            ? { kind: "standby", rootPath: options.source.rootPath }
            : options.source?.kind === "capture"
              ? // The token is NOT here: it rides the request top level as `captureToken`.
                {
                  kind: "capture",
                  endpoint: options.source.endpoint,
                  ...(options.source.worktreeId === undefined
                    ? {}
                    : { worktreeId: options.source.worktreeId }),
                  ...(options.source.harnessHome === undefined
                    ? {}
                    : { harnessHome: options.source.harnessHome }),
                  ...(options.source.platform === undefined
                    ? {}
                    : { platform: options.source.platform }),
                  ...(options.source.transport === undefined
                    ? {}
                    : { transport: options.source.transport }),
                  ...(options.source.ownerMap === undefined
                    ? {}
                    : {
                        ownerMap: {
                          gid: options.source.ownerMap.gid,
                          worktreeUid: options.source.ownerMap.worktreeUid,
                          people: options.source.ownerMap.people.map(({ id, uid }) => ({
                            id,
                            uid,
                          })),
                        },
                      }),
                }
              : { kind: "mount", hostPath: options.source?.path },
      ...(dotfilesRepository === undefined
        ? {}
        : {
            inputs: [
              {
                id: "dotfiles",
                kind: "git",
                purpose: "dotfiles",
                provider: "generic",
                url: toGitUrl(dotfilesRepository.url),
                // Omitted ref = the remote's default branch — never assumed to be `main`.
                ...(dotfilesRepository.ref === undefined ? {} : { ref: dotfilesRepository.ref }),
              },
            ],
          }),
      ...(mounts.length === 0
        ? {}
        : {
            mounts: mounts.map((mount) => ({
              hostPath: mount.hostPath,
              mountPath: mount.mountPath,
              // Omitted = the blueprint's default (read-only). Only an explicit choice is sent.
              ...(mount.readOnly === undefined ? {} : { readOnly: mount.readOnly }),
              ...(mount.bindable === undefined ? {} : { bindable: mount.bindable }),
            })),
          }),
    },
    harness: { id: options.harness.id },
    customization: {
      enableSealantd: true,
      ...(options.shell === undefined ? {} : { defaultShell: options.shell }),
      // The repository path's knobs live at customization level; archives carry their own.
      ...(dotfilesRepository?.manager === undefined
        ? {}
        : { dotfilesManager: dotfilesRepository.manager }),
      ...(dotfilesRepository?.bootstrap === undefined
        ? {}
        : { dotfilesBootstrap: dotfilesRepository.bootstrap }),
      ...(dotfilesRepository?.bootstrapCommand === undefined
        ? {}
        : { dotfilesBootstrapCommand: dotfilesRepository.bootstrapCommand }),
    },
    ...(Object.keys(runtime).length === 0 ? {} : { runtime }),
    target: {
      os:
        options.baseImage !== undefined
          ? { family: "custom", mode: "require", baseImage: options.baseImage }
          : { family: options.os ?? "fedora", mode: "prefer" },
      runtime:
        normalizedNodeId !== undefined
          ? { family: "paired-node", mode: "require" }
          : options.runtime === undefined
            ? { family: "auto", mode: "prefer" }
            : { family: options.runtime, mode: "require" },
    },
    lifecycle: {
      startup: { foreground: { kind: "command", run: "sleep infinity", shell: "bash" } },
    },
    ...(tooling === undefined ? {} : { tooling }),
    ...(credentials === undefined ? {} : { credentials }),
    // The policy and the secrets' descriptions are the spec's; their values never are.
    ...(options.networkPolicy === undefined ? {} : { networkPolicy: options.networkPolicy }),
    ...(options.brokeredSecrets === undefined || options.brokeredSecrets.length === 0
      ? {}
      : { brokeredSecrets: options.brokeredSecrets }),
  };

  return {
    payload: {
      ownerUserId: config.hostLocal.ownerUserId,
      ...(options.imageScopeId === undefined ? {} : { imageScopeId: options.imageScopeId }),
      registryId: config.hostLocal.registryId,
      repository: sanitizeRepoSlug(tail),
      tag: `sdk-${randomUUID().slice(0, 8)}`,
      ...(options.name === undefined ? {} : { name: options.name }),
      ...(options.ttl === undefined ? {} : { ttlSeconds: parseTtlSeconds(options.ttl) }),
      ...(options.idempotencyKey === undefined ? {} : { idempotencyKey: options.idempotencyKey }),
      ...(options.launchId === undefined ? {} : { launchId: options.launchId }),
      ...(options.controlScope === undefined ? {} : { controlScope: options.controlScope }),
      ...(normalizedNodeId === undefined ? {} : { nodeId: normalizedNodeId }),
      ...(options.sshAsOwner === true ? { sshAsOwner: true } : {}),
      spec,
      ...(secretEnv === undefined ? {} : { secretEnv }),
      // The capture credential is the one secret outside `secretEnv`: sealed and delivered the
      // same way by the control plane, under its platform-owned name.
      ...(options.source?.kind === "capture" ? { captureToken: options.source.token } : {}),
      // Sealed by the control plane and handed only to the workspace's egress proxy.
      ...(options.brokeredSecretValues === undefined ||
      Object.keys(options.brokeredSecretValues).length === 0
        ? {}
        : { brokeredSecretValues: options.brokeredSecretValues }),
    } satisfies CreateWorkspaceRequest,
  };
};

/** The harness id a workspace's spec names (`harness.id`, as `buildCreateWorkspaceRequest` writes it). */
export const specHarnessId = (spec: unknown): string | undefined => {
  const harness = Predicate.isObject(spec) ? spec["harness"] : undefined;
  const id = Predicate.isObject(harness) ? harness["id"] : undefined;
  return typeof id === "string" ? id : undefined;
};
