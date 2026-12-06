/**
 * The `docker run` arguments of a workspace container, its Docker service provisioned first.
 */

import {
  EXECUTOR_CAPTURE_SOCKET,
  EXECUTOR_CONTROL_MOUNT,
} from "@sealant/api-contracts/control-scope";

import { captureOwnerMapEnv } from "../capture-source.js";
import { daemonTelemetryEnv } from "../daemon-telemetry.js";
import { proxiedWorkspaceArgs } from "../docker-egress-proxy.js";
import { networkGateArgs } from "../docker-egress.js";
import { dockerMemoryArgs } from "../docker-memory-limits.js";
import type { RuntimeLaunchIdentity } from "../launch-retention.js";
import { dockerBindArgsForIntent } from "../mount-intent.js";
import type { RuntimeAdapterLaunchInput } from "../runtime-adapter.js";
import { CONTROL_SCOPE_LABEL, STOP_GRACE_LABEL } from "./config.js";
import type { DockerContainerAcquisition } from "./containers.js";
import type { DockerAdapterContext } from "./context.js";
import { buildControlSocketMountArgs } from "./control-socket.js";
import { provisionDockerService, type DockerServiceProvision } from "./docker-service.js";
import { guardNetwork } from "./guard.js";
import { memoryLimits, reversePathNetworkArgs } from "./host.js";
import {
  envArgsFromBlueprint,
  extraMountArgs,
  resolveWorkspaceAuthKeyBase64,
  resolveWorkspaceCloneAuth,
  userEnvArgs,
  workspaceMountArgs,
} from "./launch-args.js";
import type { DockerVolumeLaunchMountPlan } from "./mounts.js";

/** What a launch has made so far, for its failure path (`cleanupFailedLaunch`, the policy). */
export interface DockerLaunchState {
  acquisition: DockerContainerAcquisition | undefined;
  dockerService: DockerServiceProvision | undefined;
  egressNetworkName: string | undefined;
  proxyLaunched: boolean;
  /** The executor it created, adopted or found ended: from then on a capture launch keeps it. */
  executor: { readonly identity: RuntimeLaunchIdentity; readonly ended: boolean } | undefined;
}

/**
 * The workspace's Docker service, when it has one, and the `docker run` arguments of its
 * container: its networks, env, mounts, limits and gate.
 */
export const runArgs = async (
  ctx: DockerAdapterContext,
  parsed: RuntimeAdapterLaunchInput,
  launch: {
    readonly containerName: string;
    readonly controlScope: string | undefined;
    readonly controlScopeMode: number;
    readonly volumeMountPlan: DockerVolumeLaunchMountPlan | undefined;
    readonly gate: ReturnType<typeof networkGateArgs> | undefined;
    readonly proxied: { readonly proxyIp: string; readonly caCertPem: string } | undefined;
    readonly cloudMetadataReachable: boolean;
    readonly imageReference: string;
    readonly holdsCaptures: boolean;
    readonly state: DockerLaunchState;
  },
): Promise<Array<string>> => {
  const {
    containerName,
    controlScope,
    controlScopeMode,
    volumeMountPlan,
    gate,
    proxied,
    cloudMetadataReachable,
    imageReference,
    holdsCaptures,
    state,
  } = launch;
  const sockets = parsed.blueprint.runtime.executorSockets;
  const mountArgsForIntent = volumeMountPlan?.mountArgsForIntent ?? dockerBindArgsForIntent;
  const plannedStopGrace = holdsCaptures ? ctx.captureStopGraceSeconds : ctx.stopGraceSeconds;
  const dockerServiceEnabled = parsed.blueprint.tooling.services?.docker?.enabled === true;
  const egressNetworkName = state.egressNetworkName;
  // Behind a proxy the workspace stays on its isolated network alone: its Docker service joins
  // that network under the `docker` alias instead of the workspace joining the service's
  // routed bridge, which would give it a way out past the proxy.
  const dockerService = dockerServiceEnabled
    ? await provisionDockerService(
        ctx,
        containerName,
        (id, name) => guardNetwork(ctx, id, name, cloudMetadataReachable),
        proxied === undefined ? undefined : egressNetworkName,
      )
    : undefined;
  state.dockerService = dockerService;
  const dockerServiceAlias = dockerService === undefined ? undefined : "docker";
  const dockerNetworkName = proxied === undefined ? dockerService?.networkName : undefined;
  // Every route the guard adds is one a packet socket could skip: with the guard on, root has
  // no NET_RAW (and `sudo` cannot get it back from the bounding set).
  const guardsRoutes = ctx.egress !== undefined || !cloudMetadataReachable;
  // SSH "access" now means the gateway should be able to reach a shell over the daemon control
  // socket — it no longer publishes/injects an inner sshd (gateway-spec §4.3). The control reach is
  // always available via `docker exec` (or the §2.2 bind-mount), so no SSH port or `SEALANT_SSH_*`
  // env is plumbed here.
  const workspaceCloneAuth = resolveWorkspaceCloneAuth(ctx, parsed);
  const workspaceAuthKeyBase64 =
    workspaceCloneAuth?.type === "file-ref"
      ? await resolveWorkspaceAuthKeyBase64(ctx, workspaceCloneAuth)
      : undefined;
  const workspaceAuthEnvArgs =
    workspaceAuthKeyBase64 === undefined
      ? []
      : ["-e", `SEALANT_WORKSPACE_AUTH_KEY_BASE64=${workspaceAuthKeyBase64}`];
  const workspaceHttpAuthEnvArgs =
    workspaceCloneAuth?.type === "http-token"
      ? [
          "-e",
          `SEALANT_WORKSPACE_HTTP_USERNAME=${workspaceCloneAuth.username}`,
          "-e",
          `SEALANT_WORKSPACE_HTTP_TOKEN=${workspaceCloneAuth.token}`,
        ]
      : [];
  // Connected-account env injections (e.g. CLAUDE_CODE_OAUTH_TOKEN, GITHUB_TOKEN) join the `-e`
  // args with the same exposure profile as the clone tokens above (plaintext-argv hardening is a
  // tracked pre-existing item, design doc §6).
  const credentialEnvArgs = Object.entries(parsed.credentialEnv ?? {}).flatMap(([key, value]) => [
    "-e",
    `${key}=${value}`,
  ]);
  // §2.2 opt-in fast path: bind-mount the daemon's socket *parent dir* to a per-container host dir
  // so the gateway can connect directly. We mount the parent (the daemon creates control.sock
  // inside it) and create the host dir 0700 to the gateway/worker uid before `docker run`.
  const controlSocketMountArgs =
    volumeMountPlan?.controlSocketMountArgs ??
    (await buildControlSocketMountArgs(
      ctx,
      controlScope ?? containerName,
      // The legacy mount keeps its directory's mode unless the launch names the scope or asks
      // for the session channel in it.
      parsed.controlScope !== undefined || sockets?.session === true ? controlScopeMode : undefined,
    ));
  // sealant sets this, not the caller (`SEALANT_*` is refused in caller env): captures and
  // presigned object requests go to the caller's relay in the control scope.
  const captureDialArgs =
    sockets?.capture === true
      ? ["-e", `SEALANT_CAPTURE_DIAL=unix:${EXECUTOR_CONTROL_MOUNT}/${EXECUTOR_CAPTURE_SOCKET}`]
      : [];
  // Worker-staged dotfiles archives ride a read-only bind; boot consumes them synchronously
  // before the control socket binds, so the mount must exist at `docker run` time.
  const dotfilesArchiveArgs =
    parsed.dotfilesArchiveDir === undefined
      ? []
      : [
          ...mountArgsForIntent({
            sourcePath: parsed.dotfilesArchiveDir,
            mountPath: "/run/sealant/dotfiles",
            readOnly: true,
            purpose: "launch-material",
          }),
          "-e",
          "SEALANT_DOTFILES_ARCHIVE_DIR=/run/sealant/dotfiles",
        ];
  // Worker-resolved platform launch env (dotfiles clone auth). After every blueprint env so a
  // stored-spec entry cannot shadow a resolved token; before credentialEnv, which stays last.
  const platformEnvArgs = Object.entries(parsed.platformEnv ?? {}).flatMap(([key, value]) => [
    "-e",
    `${key}=${value}`,
  ]);
  // The transient secret channel: a read-only bind of the worker-staged file plus the boot input
  // naming it. The values never appear in this argv, in container env, or in `docker inspect`.
  const secretEnvArgs =
    parsed.secretEnvDir === undefined
      ? []
      : [
          ...mountArgsForIntent({
            sourcePath: parsed.secretEnvDir,
            mountPath: "/run/sealant/secrets",
            readOnly: true,
            purpose: "launch-material",
          }),
          "-e",
          "SEALANT_SECRET_ENV_FILE=/run/sealant/secrets/env.json",
        ];
  const workspaceNetworks = [dockerNetworkName, ctx.workspaceNetwork, egressNetworkName].filter(
    (network): network is string => network !== undefined,
  );
  const args = [
    "run",
    "-d",
    "--runtime",
    parsed.blueprint.runtime.ociRuntime,
    "--name",
    containerName,
    // The planned-stop grace rides a label (`plannedStop` reads it). The container's own
    // StopTimeout is what a stop nobody planned gives sealantd — a plain `docker stop`, and
    // dockerd's shutdown and restore, which honor it — so it stays bounded: an hour of it
    // outlasted systemd's stop of docker.service and hung dockerd's restart behind it.
    "--label",
    `${STOP_GRACE_LABEL}=${String(plannedStopGrace)}`,
    "--stop-timeout",
    String(Math.min(ctx.containerStopTimeoutSeconds, plannedStopGrace)),
    // Caller/project env comes FIRST among all `-e` emissions — see `userEnvArgs`.
    ...userEnvArgs(parsed),
    // Networks: the per-workspace sidecar network first (it carries the `docker` alias the
    // DOCKER_HOST below resolves), then the deployment's shared network when configured. Two
    // `--network` flags on one `run` attach both at creation, so the daemon's boot — which may
    // fetch its plan over the shared network — never races a later `network connect`.
    // Behind a proxy the workspace's own network is an isolated bridge, where the host has no
    // address and never asks for the workspace's: its flags stay plain.
    ...(proxied === undefined
      ? await reversePathNetworkArgs(ctx, workspaceNetworks)
      : workspaceNetworks.flatMap((network) => ["--network", network])),
    // The host itself stays reachable by name on every engine: a Linux daemon has no
    // `host.docker.internal` of its own, and `host-gateway` resolves to the bridge gateway.
    // Not behind a proxy: the isolated network has no gateway on the host to resolve to.
    ...(proxied === undefined ? ["--add-host", "host.docker.internal:host-gateway"] : []),
    ...(proxied === undefined
      ? []
      : proxiedWorkspaceArgs({ ...proxied, dockerService: dockerServiceAlias !== undefined })),
    ...(dockerServiceAlias === undefined
      ? []
      : ["-e", "DOCKER_HOST=tcp://docker:2375", "-e", "DOCKER_TLS_CERTDIR="]),
    "-w",
    parsed.blueprint.runtime.workingDirectory,
    ...workspaceAuthEnvArgs,
    ...workspaceHttpAuthEnvArgs,
    ...controlSocketMountArgs,
    ...dotfilesArchiveArgs,
    ...secretEnvArgs,
    ...workspaceMountArgs(parsed, mountArgsForIntent),
    ...extraMountArgs(parsed, mountArgsForIntent),
    ...envArgsFromBlueprint(parsed, ctx.mountAllowedStoreRoots, ctx.captureStopGraceSeconds),
    // The daemon's trace and Sentry project, after the blueprint's env so a stored spec cannot
    // point the daemon's telemetry elsewhere.
    ...daemonTelemetryEnv(parsed.telemetry).flatMap(([key, value]) => ["-e", `${key}=${value}`]),
    ...captureDialArgs,
    // Only a named scope is labelled: without the label, the scope is the container's name.
    ...(parsed.controlScope === undefined
      ? []
      : ["--label", `${CONTROL_SCOPE_LABEL}=${parsed.controlScope}`]),
    ...platformEnvArgs,
    // Injected connected-account credentials come LAST: docker applies last-wins for duplicate
    // -e flags, so a blueprint `runtime.env` entry must not shadow the securely-resolved token
    // (e.g. a user-set GITHUB_TOKEN overriding the injected connected-account identity).
    ...credentialEnvArgs,
    // The capture owner map after everything, so no lane can override it (`captureOwnerMapEnv`).
    ...captureOwnerMapEnv(parsed.blueprint.sources.workspace).flatMap(([key, value]) => [
      "-e",
      `${key}=${value}`,
    ]),
    // A packet socket skips the routing table, so root could reach a refused address with raw
    // frames past the guard's routes. Dropped from the bounding set, `sudo` cannot get it
    // back; `ping` keeps working through Docker's `ping_group_range`.
    ...(guardsRoutes ? ["--cap-drop", "NET_RAW"] : []),
    ...(ctx.memoryPolicy === undefined
      ? []
      : dockerMemoryArgs((await memoryLimits(ctx)).workspace)),
    ...(gate?.entrypoint ?? []),
    imageReference,
    ...(gate?.args ?? []),
  ];
  // Never `--rm` a capture workspace: Docker would delete its disk the moment it exits, and
  // an exit (75 after an incomplete final flush) is exactly when that disk is the only copy.
  if (ctx.autoRemove && !holdsCaptures) {
    args.splice(2, 0, "--rm");
  }
  return args;
};
