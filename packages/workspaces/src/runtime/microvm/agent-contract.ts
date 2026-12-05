/**
 * The contract between the `microvm` runtime adapter and the agent baked into the MicroVM image
 * (`packages/workspaces/microvm-image/agent.mjs`). The agent is plain JavaScript with no
 * dependencies, so this file is the ONE typed statement of the wire shapes; the agent mirrors
 * it by hand and the agent tests validate its behaviour against these schemas.
 *
 * Why an agent exists at all (sealantd ADR-0013, AWS Lambda MicroVMs networking):
 *
 *   - sealantd's own WebSocket control frontend is mutual-TLS only, and the MicroVM's inbound
 *     endpoint terminates TLS at the AWS proxy, so a plaintext WebSocket ↔ control-socket relay
 *     inside the VM is required (`/sealant/control`).
 *   - `RunMicrovm` takes no environment, no tags and no secrets: `runHookPayload` (≤ 4096
 *     characters per the API constraint) is the only per-run input, delivered to the image's
 *     `/run` lifecycle hook. Everything a launch needs — boot env, the sealed secret env file,
 *     dotfiles — is therefore PUSHED to the agent over the VM's authenticated endpoint
 *     (`/sealant/launch`) once the VM is RUNNING, and only then does the agent start
 *     `sealantd boot`. No secret ever passes through an AWS API field.
 *   - The platform's lifecycle hooks (`/suspend`, `/terminate`) must flush captures before the
 *     VM goes away; the agent runs `sealantctl capture flush` for them.
 *
 * Sources (read 2026-09-13):
 *   https://docs.aws.amazon.com/lambda/latest/microvm-api/API_RunMicrovm.html
 *   https://docs.aws.amazon.com/lambda/latest/dg/microvms-launching.html#microvms-launching-lifecycle-hooks
 *   https://docs.aws.amazon.com/lambda/latest/dg/microvms-networking.html
 */
import { createHmac } from "node:crypto";

import { NonEmpty, StrictStruct, TrimmedNonEmpty } from "@sealant/validators/schema";
import { Schema } from "effect";

/** Legacy non-Docker guest protocol version, retained for existing MicroVM images. */
export const AGENT_CONTRACT_VERSION = 1;
/** Guest protocol version that makes the Docker service a required launch capability. */
export const DOCKER_AGENT_CONTRACT_VERSION = 2;

/**
 * The one port the agent listens on: the endpoint's default target port, and the port the
 * image registers for lifecycle hooks (`hooks.port` on the image) — one listener serves both.
 */
export const AGENT_DEFAULT_PORT = 8080;

/** Where the platform POSTs lifecycle hooks (OpenAPI `servers.url` of the runtime hooks spec). */
export const HOOK_ROUTE_PREFIX = "/aws/lambda-microvms/runtime/v1";

export const AGENT_LAUNCH_ROUTE = "/sealant/launch";
export const AGENT_HEALTH_ROUTE = "/sealant/health";
export const AGENT_CONTROL_ROUTE = "/sealant/control";
/**
 * Recovery of a retained capture VM whose daemon ended while the VM runs on (sealantd exited 75
 * after an incomplete final flush): the agent starts `sealantd boot` again ON THE VM'S OWN DISK in
 * sealantd's recovery mode. Authorised by the control token. An agent without this route (an
 * image built before it) answers 404, which the adapter reports as `unsupported`.
 */
export const AGENT_RECOVER_ROUTE = "/sealant/recover";

/** In-VM paths; the same ones every other runtime family uses. */
export const CONTROL_SOCKET_PATH = "/run/sealant/control.sock";
/** Guest-local Docker socket. The Docker-capable image never opens a TCP listener. */
export const DOCKER_SOCKET_PATH = "/run/docker/docker.sock";
export const SECRET_ENV_FILE_PATH = "/run/sealant/secrets/env.json";
export const DOTFILES_ARCHIVE_DIR = "/run/sealant/dotfiles";

/** Header the AWS proxy reads the endpoint token from, and the one that picks the target port. */
export const PROXY_AUTH_HEADER = "X-aws-proxy-auth";
export const PROXY_PORT_HEADER = "X-aws-proxy-port";

/** WebSocket subprotocols the proxy accepts instead of the headers (browser clients). */
export const PROXY_SUBPROTOCOL = "lambda-microvms";
export const proxyAuthSubprotocol = (token: string): string =>
  `${PROXY_SUBPROTOCOL}.authentication.${token}`;
export const proxyPortSubprotocol = (port: number): string => `${PROXY_SUBPROTOCOL}.port.${port}`;

/**
 * What `RunMicrovm.runHookPayload` carries, delivered verbatim to the agent's `/run` hook. Only
 * the launch secret — never env, never the secret file — so the payload fits the API's limit
 * and nothing sensitive beyond a one-launch bootstrap credential passes through an AWS API
 * field (whether CloudTrail records request parameters for RunMicrovm is unconfirmed).
 */
const runHookPayloadFields = {
  runId: TrimmedNonEmpty,
  launchSecret: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
};

/** Existing run-hook payload for a launch with no required guest service. */
export const runHookPayloadV1Schema = StrictStruct({
  version: Schema.Literal(AGENT_CONTRACT_VERSION),
  ...runHookPayloadFields,
});

/** Run-hook payload that requires the Docker-capable guest image. */
export const runHookPayloadV2Schema = StrictStruct({
  version: Schema.Literal(DOCKER_AGENT_CONTRACT_VERSION),
  ...runHookPayloadFields,
  services: StrictStruct({ docker: Schema.Literal("required") }),
});

/** Run-hook payload accepted by current and legacy-compatible guest images. */
export const runHookPayloadSchema = Schema.Union([runHookPayloadV1Schema, runHookPayloadV2Schema]);

export type RunHookPayload = typeof runHookPayloadSchema.Type;

/**
 * The launch secret binds the launch-material push to the launch that created the VM: the
 * adapter derives it from the deployment's control bearer token and the run id, so a
 * redelivered launch for the same run computes the same secret and adopts the VM. It authorises
 * exactly one thing — the first `/sealant/launch` — after which the agent only honours the
 * control token it received inside that push.
 */
export const launchSecretForRun = (controlBearerToken: string, runId: string): string =>
  createHmac("sha256", controlBearerToken).update(`sealant-microvm-launch:${runId}`).digest("hex");

const dotfilesArchiveSchema = StrictStruct({
  name: TrimmedNonEmpty.check(
    Schema.isPattern(/^[A-Za-z0-9._-]+$/, { message: "archive names are plain file names" }),
  ),
  contentBase64: NonEmpty,
});

const agentLaunchRequestFields = {
  runId: TrimmedNonEmpty,
  /** Authenticates every later `/sealant/control` and `/sealant/health` request. */
  controlToken: TrimmedNonEmpty,
  /**
   * The agent's kill switch for a hung `sealantctl capture flush` inside the suspend/terminate
   * hooks. Not the flush's budget: sealantd clamps a flush to its own 10 s shutdown grace.
   */
  flushTimeoutMs: Schema.Int.check(Schema.isGreaterThan(0)),
  /** The `sealantd boot` process environment (non-secret boot facts AND launch-time env). */
  bootEnv: Schema.Record(
    Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/)),
    Schema.String,
  ),
  /** Contents of `SEALANT_SECRET_ENV_FILE` (a JSON object), written 0600 before boot. */
  secretEnvJson: Schema.optional(NonEmpty),
  dotfiles: Schema.optional(
    StrictStruct({
      manifestJson: NonEmpty,
      archives: Schema.Array(dotfilesArchiveSchema),
    }),
  ),
};

/** Existing launch request for a workspace with no required guest service. */
export const agentLaunchRequestV1Schema = StrictStruct({
  version: Schema.Literal(AGENT_CONTRACT_VERSION),
  ...agentLaunchRequestFields,
});

/** Launch request that requires guest-local Docker before `sealantd boot` starts. */
export const agentLaunchRequestV2Schema = StrictStruct({
  version: Schema.Literal(DOCKER_AGENT_CONTRACT_VERSION),
  ...agentLaunchRequestFields,
  services: StrictStruct({ docker: Schema.Literal("required") }),
});

/** Body of `POST /sealant/launch`; the launch secret authenticates it. */
export const agentLaunchRequestSchema = Schema.Union([
  agentLaunchRequestV1Schema,
  agentLaunchRequestV2Schema,
]);

export type AgentLaunchRequest = typeof agentLaunchRequestSchema.Type;

export const agentLaunchResponseSchema = StrictStruct({
  outcome: Schema.Literals(["booting", "already-booted"]),
});

export type AgentLaunchResponse = typeof agentLaunchResponseSchema.Type;

/** The recovery contract version (`/sealant/recover`). */
export const AGENT_RECOVER_CONTRACT_VERSION = 1;

/**
 * `POST /sealant/recover`: restart sealantd on the VM's own disk in recovery mode
 * (`sealantd boot --recovery`, after every process the dead daemon left was killed: resume its
 * own staging, no restore, no dotfiles, no lifecycle step, no harness, admission closed).
 * `secretEnvJson` is the capture token the executor was launched with
 * (`{"SEALANT_CAPTURE_TOKEN": …}`), which the control plane kept sealed for exactly this; the agent
 * writes it into the first boot's secret env file, which the recovery boot reads.
 */
export const agentRecoverRequestSchema = StrictStruct({
  version: Schema.Literal(AGENT_RECOVER_CONTRACT_VERSION),
  runId: TrimmedNonEmpty,
  secretEnvJson: NonEmpty,
});

export type AgentRecoverRequest = typeof agentRecoverRequestSchema.Type;

/**
 * `restarted`: sealantd had ended and was started again in recovery mode; `running`: it runs
 * already (nothing was done); `nothing-to-save`: the recovery boot exited 76 (sealantd
 * `EXIT_NOTHING_TO_SAVE`: the executor never materialized a capture, so no user code ran on it),
 * `detail` the daemon's own line.
 */
export const agentRecoverResponseSchema = StrictStruct({
  outcome: Schema.Literals(["restarted", "running", "nothing-to-save"]),
  detail: Schema.optional(Schema.String),
});

export type AgentRecoverResponse = typeof agentRecoverResponseSchema.Type;

/** The most output a daemon exit reports (`agent.mjs` keeps the tail of sealantd's output). */
export const DAEMON_EXIT_OUTPUT_MAX_CHARS = 4096;

const processExitSchema = StrictStruct({
  code: Schema.NullOr(Schema.Int),
  signal: Schema.NullOr(Schema.String),
  /**
   * What sealantd printed last before it exited: the end of its stdout, then the end of its
   * stderr (which has first claim on the room), so a failed boot (a dotfiles apply that failed,
   * say) says why without the VM console. The agent redacts the control token and every secret
   * env value first. Absent when the daemon printed nothing, and from agents older than this field.
   */
  output: Schema.optional(Schema.String.check(Schema.isMaxLength(DAEMON_EXIT_OUTPUT_MAX_CHARS))),
});

const dockerProbeFailureSchema = StrictStruct({
  reason: Schema.Literals(["spawn-failed", "timeout", "exited"]),
  code: Schema.Union([
    Schema.Int,
    Schema.Literals(["EACCES", "EMFILE", "ENFILE", "ENOENT", "ENOEXEC", "ENOMEM", "ETXTBSY"]),
    Schema.Null,
  ]),
  signal: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Z0-9]{1,16}$/))),
});

/** Docker service lifecycle reported by a v2 guest. */
export const dockerServiceHealthSchema = Schema.Union([
  StrictStruct({ status: Schema.Literal("starting") }),
  StrictStruct({ status: Schema.Literal("ready"), socket: Schema.Literal(DOCKER_SOCKET_PATH) }),
  StrictStruct({
    status: Schema.Literal("failed"),
    reason: Schema.Literals([
      "spawn-failed",
      "directory-preparation-failed",
      "readiness-timeout",
      "exited",
      "probe-failed",
      // Boat: the engine's own containerd did not start, or the engine answered but could not
      // run a container (readiness runs one).
      "containerd-failed",
      "container-probe-failed",
    ]),
    code: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.String),
    probe: Schema.optional(dockerProbeFailureSchema),
    /**
     * What the engine is made of (the containerd binary and socket dockerd uses, its version and
     * the shim's, whether a system containerd was there) and the failing command's last output.
     * Free text: sealant redacts and bounds it before it enters a diagnostic.
     */
    output: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
  }),
]);

/** Legacy health body returned by a v1 image. */
export const agentHealthResponseV1Schema = StrictStruct({
  booted: Schema.Boolean,
  controlSocket: Schema.Boolean,
  daemonExit: Schema.optional(processExitSchema),
});

/** Docker-aware health body returned by a v2 image. */
export const agentHealthResponseV2Schema = StrictStruct({
  version: Schema.Literal(DOCKER_AGENT_CONTRACT_VERSION),
  booted: Schema.Boolean,
  controlSocket: Schema.Boolean,
  daemonExit: Schema.optional(processExitSchema),
  services: StrictStruct({ docker: dockerServiceHealthSchema }),
});

/** `GET /sealant/health` body for either supported guest protocol version. */
export const agentHealthResponseSchema = Schema.Union([
  agentHealthResponseV2Schema,
  agentHealthResponseV1Schema,
]);

export type AgentHealthResponse = typeof agentHealthResponseSchema.Type;

/** Error body returned by an authenticated agent route. */
export const agentErrorResponseSchema = StrictStruct({
  message: NonEmpty,
});
