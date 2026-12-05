/**
 * What every piece of a Boat run's guest execution shares: the agent's routes and failures, the
 * schemas of what is sealed, and the pure reads of a run's launch state. The pieces are the guest
 * access (`access/`), the bind exchange (`binding/`), the launch (`launch/`), the tunnel's network
 * (`network/`) and capture control (`control/`); the guest transport is `transport.ts`.
 */
import { createHash } from "node:crypto";

import type { CredentialCipherError } from "@sealant/credentials";
import type { BoatRunStoreError } from "@sealant/db";
import {
  boatAdmissionPinsSchema,
  boatRunLaunchPhase,
  type BoatAdmissionPins,
  type BoatExecutionTarget,
  type BoatNetworkIntent,
  type BoatRun,
} from "@sealant/validators";
import { StrictStruct, Uuid } from "@sealant/validators/schema";
import { Effect, Redacted, Result, Schedule, Schema } from "effect";

import {
  AGENT_CONTRACT_VERSION,
  AGENT_HEALTH_ROUTE,
  AGENT_LAUNCH_ROUTE,
  AGENT_RECOVER_ROUTE,
  DOCKER_AGENT_CONTRACT_VERSION,
  agentHealthResponseSchema,
  type AgentLaunchRequest,
} from "../../microvm/agent-contract.js";
import {
  BOAT_AGENT_NETWORK_ROUTE,
  boatAgentIdentitySchema,
  boatAgentRefusalSchema,
} from "../agent-contract.js";
import type { BoatSecret } from "../config.js";
import type { BoatHostedControl } from "../connection.js";
import {
  boatLaunchDiagnostic,
  boatLaunchSummary,
  type BoatLaunchDiagnostic,
  BoatLaunchDiagnosticField,
} from "../launch-diagnostics.js";

/**
 * How long a control connection reuses the hosted access a run target was last given
 * (`BoatGuestControl.control`, SLNT-1410). Within it a daemon connection asks Boat nothing; past it
 * Boat checks the VM's labels and answers the hosted cookie again.
 */
export const HOSTED_ACCESS_REUSE_MS = 60_000;
/** Run targets whose hosted access is kept at once; the oldest goes first. */
export const HOSTED_ACCESS_KEPT = 512;
/** A run target's entry in the hosted access kept: the whole target, so no other run's matches. */
export const hostedKey = (target: BoatExecutionTarget) => JSON.stringify(target);

/** The agent's kill switch for a hung capture flush in its lifecycle hooks; none run on Boat. */
const BOAT_FLUSH_TIMEOUT_MS = 30_000;

/**
 * How long the bind proof waits for the agent to answer health to the exchanged bearer: the unit
 * starts after `network-online.target`, so a fresh VM's proxy answers for the agent for a while
 * (a 5xx of its own, not the agent's), and the first answer is slower than on a warm one. Ten
 * tries a second apart, each within the health route's own budget.
 */
export const BIND_PROOF_RETRIES = {
  times: 9,
  schedule: Schedule.spaced("1 second"),
  while: (error: unknown) => boatExecutionRetryable(error),
};

const envName = Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/));
/** What a launch is made of, sealed as the admission envelope and pushed to the agent once. */
export const envelopeSchema = StrictStruct({
  bootEnv: Schema.Record(envName, Schema.String),
  secretEnv: Schema.Record(Schema.String, Schema.String),
  pins: boatAdmissionPinsSchema,
  docker: Schema.Boolean,
});
export const bootstrapSchema = StrictStruct({
  format: Schema.Literal("sealant-bootstrap-v1"),
  identity: boatAgentIdentitySchema,
  boot_id: Uuid,
  manifest_digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  operation_id: Uuid,
  public_key: Schema.String.check(
    Schema.isMinLength(100),
    Schema.isMaxLength(4096),
    Schema.isPattern(/^-----BEGIN PUBLIC KEY-----\n[A-Za-z0-9+/=\n]+-----END PUBLIC KEY-----\n$/),
  ),
});
export const controlSchema = StrictStruct({
  origin: Schema.String,
  cookie: Schema.String,
  bearer: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
});
export const exchangeSchema = StrictStruct({ privateKey: Schema.String });

/**
 * The agent routes sealant calls over the hosted proxy, each with the budget sealant gives one
 * request and the statuses whose body the caller reads itself (every other status is a typed
 * failure).
 */
export type BoatAgentRoute = "launch" | "health" | "network" | "network-status" | "recover";
interface BoatAgentRouteSpec {
  readonly method: "GET" | "POST";
  readonly pathClass: NonNullable<BoatLaunchDiagnostic["agent"]>["pathClass"];
  readonly budgetMs: number;
  readonly answered: readonly number[];
}
export const boatAgentRoutes: Readonly<Record<BoatAgentRoute, BoatAgentRouteSpec>> = {
  launch: { method: "POST", pathClass: AGENT_LAUNCH_ROUTE, budgetMs: 30_000, answered: [200, 409] },
  health: { method: "GET", pathClass: AGENT_HEALTH_ROUTE, budgetMs: 10_000, answered: [200, 503] },
  network: {
    method: "POST",
    pathClass: BOAT_AGENT_NETWORK_ROUTE,
    budgetMs: 30_000,
    answered: [200],
  },
  "network-status": {
    method: "GET",
    pathClass: BOAT_AGENT_NETWORK_ROUTE,
    budgetMs: 10_000,
    answered: [200],
  },
  // The agent waits for a recovery boot to settle (15 s by default) before it answers.
  recover: {
    method: "POST",
    pathClass: AGENT_RECOVER_ROUTE,
    budgetMs: 45_000,
    answered: [200, 409],
  },
};

/** An answered agent request: a status the caller reads, with its parsed JSON body. */
export interface BoatAgentReply {
  readonly status: number;
  readonly body: unknown;
}

/**
 * The agent's status decides, never its text: 400 is a request sealant built wrong, 401 a bearer
 * the agent does not hold, 404 an agent without the route, 409 a refusal whose reason the body
 * names. 502/503/504 (the proxy's VM still booting, an agent not yet listening, or the agent's own
 * `503 {reason: daemon-stop-unverified | docker-stop-unverified}` on a recovery it could not
 * finish) and lost transport are the only retryable failures; their reason, when the body
 * names one, is kept.
 */
export type BoatAgentFailureCode =
  | "agent-rejected"
  | "agent-unauthorized"
  | "agent-route-missing"
  | "agent-refused"
  | "agent-not-ready"
  | "transport-unavailable";
export const boatAgentFailureCode = (status: number): BoatAgentFailureCode =>
  status === 400
    ? "agent-rejected"
    : status === 401 || status === 403
      ? "agent-unauthorized"
      : status === 404
        ? "agent-route-missing"
        : status === 409
          ? "agent-refused"
          : status === 502 || status === 503 || status === 504
            ? "agent-not-ready"
            : "transport-unavailable";
/** The one retry rule for guest work: lost transport or an agent that is not ready yet. */
export const boatExecutionRetryable = (error: unknown): boolean =>
  error instanceof BoatExecutionError &&
  (error.code === "transport-unavailable" || error.code === "agent-not-ready");
/** Failure summaries contain only classified metadata and bounded, redacted command tails. */
export class BoatExecutionError extends Schema.TaggedError<BoatExecutionError>()(
  "BoatExecutionError",
  {
    code: Schema.Literals([
      "invalid-input",
      "target-mismatch",
      "transport-unavailable",
      "invalid-reply",
      "seal-context-mismatch",
      "invocation-held",
      /** The agent's health named a daemon exit or a failed guest service: the launch is lost. */
      "guest-failed",
      /** The agent cannot carry the tunnel over HTTPS (an image older than the carrier). */
      "carrier-unavailable",
      "agent-rejected",
      "agent-unauthorized",
      "agent-route-missing",
      "agent-refused",
      "agent-not-ready",
    ]),
    diagnostic: Schema.optional(BoatLaunchDiagnosticField),
  },
) {
  /** The diagnostic is kept only as far as it is safe to show (`boatLaunchDiagnostic`). */
  constructor(props: {
    readonly code: BoatExecutionErrorCode;
    readonly diagnostic?: BoatLaunchDiagnostic | undefined;
  }) {
    super({
      code: props.code,
      ...(props.diagnostic === undefined
        ? {}
        : {
            diagnostic: boatLaunchDiagnostic(
              { diagnostic: props.diagnostic },
              props.diagnostic.step,
            ),
          }),
    });
  }

  override get message(): string {
    return `Boat execution: ${this.code}${boatLaunchSummary(this.diagnostic)}`;
  }
}

export type BoatExecutionErrorCode =
  | "invalid-input"
  | "target-mismatch"
  | "transport-unavailable"
  | "invalid-reply"
  | "seal-context-mismatch"
  | "invocation-held"
  | "guest-failed"
  | "carrier-unavailable"
  | BoatAgentFailureCode;
export type Failure = BoatExecutionError | BoatRunStoreError | CredentialCipherError;
export const attempt = <A>(code: BoatExecutionError["code"], run: () => A) =>
  Effect.try({ try: run, catch: () => new BoatExecutionError({ code }) });
/** `input` decoded with `schema`; a value it refuses fails with `code`. */
export const decode =
  <S extends Schema.Top & { readonly DecodingServices: never }>(
    code: BoatExecutionError["code"],
    schema: S,
  ) =>
  (input: unknown): Effect.Effect<S["Type"], BoatExecutionError> =>
    Schema.decodeUnknownEffect(schema)(input).pipe(
      Effect.mapError(() => new BoatExecutionError({ code })),
    );
export const io = <A>(
  run: (signal: AbortSignal) => Promise<A>,
  step: BoatLaunchDiagnostic["step"] = "agent-request",
) =>
  Effect.tryPromise({
    try: run,
    catch: (error) =>
      error instanceof BoatExecutionError
        ? error
        : new BoatExecutionError({
            code: "transport-unavailable",
            diagnostic: boatLaunchDiagnostic(error, step),
          }),
  });
export const identity = (target: BoatExecutionTarget) => ({
  deployment_id: target.deploymentId,
  instance_id: target.sandboxId,
  disk_lineage: target.diskLineage,
});
export const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return (
      "{" +
      Object.entries(value)
        .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
        .join(",") +
      "}"
    );
  return JSON.stringify(value) ?? "null";
};
export const sha256 = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");

/** What a launch is made of; sealed once and pushed to the agent as the launch body. */
export type BoatLaunchMaterial = typeof envelopeSchema.Type;

/**
 * What the agent said of a held workspace's capture when asked to recover it. `running`: its
 * daemon is up. `restarted`: the agent started sealantd again in recovery mode on the VM's disk.
 * `nothing-to-save` carries the agent's basis: `no-launch` (this boot was bound and never
 * launched: nothing ran) or `daemon` (the recovery boot found no materialized capture, sealantd
 * exit 76), with the daemon's own line when it gave one.
 */
export type BoatRecoveryOutcome =
  | "running"
  | "restarted"
  | {
      readonly outcome: "nothing-to-save";
      readonly basis: "no-launch" | "daemon";
      readonly detail?: string;
    };

/**
 * What a run's records and its agent say of the daemon on its VM, in one read. `up`: the agent
 * reports the launch it accepted on this boot, and names no exit. `exited`: the agent's health
 * names the daemon's exit. `not-booted`: the agent reports no launch on this boot. `never-launched`:
 * the run was fenced before any launch push, so nothing ran.
 * `unasked`: the launch has not been accepted yet (or never bound a bearer), so the agent's
 * `booted: false` would describe a launch still in flight; it is not asked.
 */
export type BoatDaemonObservation =
  | { readonly kind: "up" | "not-booted" | "never-launched" | "unasked" }
  | {
      readonly kind: "exited";
      readonly exitCode: number | null;
      /** A signal name as the agent gave it, or `unrecognized` for anything that is not one. */
      readonly signal: string | null;
      /** The daemon's last output, bounded, with the run's bearer redacted. */
      readonly output?: string;
    };

/** A current observation, never durable authority to admit a later request. */
export interface BoatReadyReceipt {
  readonly runtimeId: string;
  /** The boot the launch was accepted on: the agent's launch record is per boot. */
  readonly bootId: string;
  /** Digest of the binding and the frozen resource and tunnel receipts the launch ran under. */
  readonly isolationReceipt: string;
  /** `none`: a run without resources has no tunnel, so nothing shook hands and nothing resolves. */
  readonly handshake: "verified" | "none";
  readonly dns: "udp-and-tcp" | "none";
  readonly admission: "held";
}
/** Private key stays redacted until the authenticated HTTPS body is serialized. */
export interface BoatGuestNetworkInput {
  readonly network: BoatNetworkIntent;
  readonly privateKey: Redacted.Redacted;
  readonly publicKey: string;
  readonly gatewayKey: string;
}
/** This acknowledgement proves configuration, not a handshake, resource reach or daemon health. */
export interface BoatGuestNetworkReceipt {
  readonly receipt: string;
  readonly handshake: "unverified";
  readonly admission: "held";
}
/**
 * sealant's end of the tunnel's WebSocket carrier: the URL and the headers that authenticate it.
 */
export interface BoatTunnelConnection {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}
/** The launch body the agent contract names, from the sealed material and the exchanged bearer. */
export const boatLaunchRequest = (
  material: BoatLaunchMaterial,
  runId: string,
  bearer: string,
): AgentLaunchRequest => {
  const common = {
    runId,
    controlToken: bearer,
    flushTimeoutMs: BOAT_FLUSH_TIMEOUT_MS,
    bootEnv: material.bootEnv,
    secretEnvJson: JSON.stringify(material.secretEnv),
  };
  return material.docker
    ? { version: DOCKER_AGENT_CONTRACT_VERSION, ...common, services: { docker: "required" } }
    : { version: AGENT_CONTRACT_VERSION, ...common };
};

export const bindingOf = (run: BoatRun, target: BoatExecutionTarget) => ({
  identity: identity(target),
  boot_id: target.bootId,
  epoch: run.admissionEpoch ?? undefined,
  operation_id: run.admissionOperationId ?? undefined,
});
/** A launch frozen with no resource network: its workspace was created without resources. */
export const withoutResources = (run: BoatRun) =>
  run.isolation !== null && "resources" in run.isolation;
/** What the readiness receipt digests: the binding and the frozen isolation receipts. */
export const isolationReceiptOf = (run: BoatRun, target: BoatExecutionTarget) =>
  sha256(
    canonical(
      run.isolation !== null && "resources" in run.isolation
        ? { binding: bindingOf(run, target), resources: run.isolation.resources }
        : {
            binding: bindingOf(run, target),
            resource_receipt: run.isolation?.resourceReceipt,
            tunnel_receipt: run.isolation?.tunnelReceipt,
          },
    ),
  );
export const bindingReceiptOf = (target: BoatExecutionTarget, exchangeId: string) =>
  sha256(
    canonical({ identity: identity(target), boot_id: target.bootId, operation_id: exchangeId }),
  );
/** What every secret of a run is sealed under: its bound target and its exchange. */
export interface SealContext {
  readonly target: BoatExecutionTarget;
  readonly exchangeId: string;
}
/** A run whose bind exchange is reserved: the launch owner acts on nothing less. */
export type BoundRun = BoatRun & SealContext;
/** What an external call must find unmoved when it returns: the launch, not the VM's observation. */
export const launchState = (run: BoatRun) => ({
  phase: boatRunLaunchPhase(run),
  target: run.target,
  exchangeId: run.exchangeId,
  sealedControl: run.sealedControl,
  admissionOperationId: run.admissionOperationId,
  admissionEpoch: run.admissionEpoch,
  isolation: run.isolation,
});

/** The run with its bind exchange reserved, or fenced before one: what the launch owner owns. */
export const bound = (run: BoatRun | undefined): Effect.Effect<BoundRun, BoatExecutionError> => {
  if (run === undefined || run.target === null)
    return Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
  const { target, exchangeId } = run;
  if (exchangeId === null)
    return run.fencedAt === null
      ? Effect.fail(new BoatExecutionError({ code: "invalid-input" }))
      : Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
  return Effect.succeed({ ...run, target, exchangeId });
};

/** What a guest request is made with: the hosted access Boat gave and the run's bearer. */
export interface BoatGuestConnection {
  readonly hosted: BoatHostedControl;
  readonly bearer: BoatSecret;
}

/** A 409 whose body names a reason is the agent's refusal; typed, so it reads as one. */
export const refusal = (
  route: BoatAgentRoute,
  reply: BoatAgentReply,
  known: readonly string[],
): BoatExecutionError => {
  const parsed = Schema.decodeUnknownResult(boatAgentRefusalSchema)(reply.body);
  if (Result.isFailure(parsed) || !known.includes(parsed.success.reason))
    return new BoatExecutionError({ code: "invalid-reply" });
  return new BoatExecutionError({
    code: "agent-refused",
    diagnostic: {
      step: "agent-request",
      errorClass: "BoatExecutionError",
      code: "agent-refused",
      provider: { operation: `agent-${route}`, status: reply.status, causeClass: null },
      agent: {
        pathClass: boatAgentRoutes[route].pathClass,
        responseTail: "",
        reason: parsed.success.reason,
      },
    },
  });
};

/**
 * The agent's health, parsed. The route lists 503 as answered because the agent's own health
 * is a JSON 503 before a launch and while its daemon is down; a 503 of any other shape is the
 * hosted proxy's (its VM booting, the agent's port not open yet): not ready, retried, never an
 * invalid reply.
 */
export const healthReply = (reply: BoatAgentReply) =>
  Effect.suspend(() => {
    const parsed = Schema.decodeUnknownResult(agentHealthResponseSchema)(reply.body);
    if (Result.isSuccess(parsed)) return Effect.succeed(parsed.success);
    return Effect.fail(
      reply.status === 503
        ? new BoatExecutionError({
            code: "agent-not-ready",
            diagnostic: {
              step: "agent-request",
              errorClass: "BoatExecutionError",
              code: "agent-not-ready",
              provider: { operation: "agent-health", status: reply.status, causeClass: null },
              agent: { pathClass: AGENT_HEALTH_ROUTE, responseTail: "" },
            },
          })
        : new BoatExecutionError({ code: "invalid-reply" }),
    );
  });

export type { BoatAdmissionPins };
