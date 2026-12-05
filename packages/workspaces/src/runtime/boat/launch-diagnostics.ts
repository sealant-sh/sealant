import { Result, Schema, SchemaTransformation } from "effect";

import { safeCommandTail } from "../../images/boat/command-diagnostics.js";
import { BoatApiError, boatProviderFailureSchema } from "./config.js";

/** What a diagnostic keeps of a guest service's output: its last lines, at most this many bytes. */
const GUEST_OUTPUT_LINES = 20;
const GUEST_OUTPUT_BYTES = 2048;
// Values shorter than this are not redacted: replacing every "1" or "on" would destroy the text,
// and a value that short is not a credential (the agent uses the same bound).
const MIN_REDACTED_LENGTH = 8;
const URL_PATTERN = /\b(https?|wss?|ssh|git):\/\/(?:[^\s/?#<>"'@]*@)?([^\s/?#<>"']+)[^\s<>"']*/gi;

/**
 * A guest service's output as a diagnostic may carry it. A URL keeps only its scheme and host (which
 * endpoint a boot could not reach is the point of the tail; a path or query can hold a presigned
 * signature, userinfo a password), then the command-tail redactions apply: private keys, `Bearer`
 * and `Basic` values, and `token=`-shaped assignments. The last {@link GUEST_OUTPUT_LINES} lines are
 * kept, and at most {@link GUEST_OUTPUT_BYTES} bytes of them.
 */
const safeGuestOutput = (raw: string): string => {
  const text = safeCommandTail(
    // JSON serializers may escape `/` as `\/`; unescape first so such a URL loses its query too.
    raw
      .replaceAll("\\/", "/")
      .replace(URL_PATTERN, (_url, scheme: string, host: string) => `[url ${scheme} ${host}]`),
  )
    .trim()
    .split("\n")
    .slice(-GUEST_OUTPUT_LINES)
    .join("\n");
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - GUEST_OUTPUT_BYTES);
  while (start < bytes.length && ((bytes[start] ?? 0) & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString("utf8");
};

/**
 * The output to put in a diagnostic, with every value in `secrets` removed first: what the launch
 * delivered (the agent removes the same values, but an older agent may not have). The diagnostic's
 * own schema then bounds it and removes what is shaped like a secret.
 */
export const boatGuestOutput = (raw: string, secrets: readonly string[]): string => {
  let text = raw;
  // A daemon may print a value as it is, JSON-escaped (with or without `\/`), or base64-encoded.
  const forms = [...new Set(secrets)]
    .filter((value) => value.length >= MIN_REDACTED_LENGTH)
    .flatMap((value) => {
      const escaped = JSON.stringify(value).slice(1, -1);
      return [
        value,
        escaped,
        escaped.replaceAll("/", "\\/"),
        Buffer.from(value).toString("base64").replace(/=+$/, ""),
      ];
    });
  for (const form of [...new Set(forms)].toSorted((a, b) => b.length - a.length)) {
    text = text.split(form).join("[REDACTED]");
  }
  return text;
};

/** Fixed names only. Exception messages, request bodies and bootstrap replies can contain secrets. */
const diagnosticSchema = Schema.Struct({
  step: Schema.Literals([
    "prepare-launch",
    "prepare-allocation",
    "read-source",
    "create",
    "discover",
    "observe-sandbox",
    "read-boot-id",
    "bind-exchange",
    "host-agent",
    "agent-request",
    "readiness",
    "control",
    "report-started",
    "report-ready",
    "credentials",
  ]),
  errorClass: Schema.Literals([
    "BoatApiError",
    "BoatAllocationError",
    "BoatRunStoreError",
    "BoatExecutionError",
    "BoatReadinessError",
    "BoatResourcesError",
    "BoatTunnelError",
    "BoatTunnelCredentialsError",
    "BoatTunnelStoreError",
    "ResourceInstanceRepoError",
    "BoatAdapterError",
    "TransportError",
    "SealantControlError",
    "SealantUnexpectedError",
    // A refused decode. `ZodError` stays so a diagnostic recorded before the move still reads.
    "SchemaError",
    "ZodError",
    "Error",
    "TypeError",
    "SyntaxError",
    "TimeoutError",
    "unknown",
  ]),
  code: Schema.optional(
    Schema.Literals([
      "invalid-input",
      "provider-unavailable",
      "allocation-pending",
      "allocation-held",
      "source-mismatch",
      "target-mismatch",
      "transport-unavailable",
      "invalid-reply",
      "seal-context-mismatch",
      "invocation-held",
      "agent-rejected",
      "agent-unauthorized",
      "agent-route-missing",
      "agent-refused",
      "agent-not-ready",
      "guest-failed",
      "carrier-unavailable",
      "admission-refused",
      "account-unavailable",
      "launch-held",
      "close-pending",
      "held",
      "unavailable",
      "binding-conflict",
      "stale-transition",
      "run-stopped",
      "pin-unavailable",
      "invalid-record",
      "gateway-unavailable",
      "ownership-conflict",
      "sandbox-absent",
    ]),
  ),
  sandboxState: Schema.optional(
    Schema.Literals([
      "init",
      "provisioning",
      "provisioned",
      "cloning",
      "ready",
      "idle",
      "running",
      "archiving",
      "archived",
      "error",
      "cancelled",
    ]),
  ),
  hydrated: Schema.optional(Schema.Boolean),
  /** Boat's progress copying the snapshot onto the VM, when it was still at it (SLNT-1397). */
  hydration: Schema.optional(
    Schema.Struct({
      phase: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z][a-z-]{0,31}$/))),
      percent: Schema.optional(
        Schema.Int.check(Schema.isGreaterThanOrEqualTo(0), Schema.isLessThanOrEqualTo(100)),
      ),
    }),
  ),
  /** How long VM preparation waited before it stopped, in whole seconds. */
  waitedSeconds: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  resourceOperation: Schema.optional(
    Schema.Literals([
      "check-authority",
      "prepare-credentials",
      "allocate-subnet",
      "persist-network",
      "read-resources",
      "configure-gateway",
      "settle-gateway",
      "isolate-guest",
    ]),
  ),
  provider: Schema.optional(boatProviderFailureSchema),
  /** The guest agent's answer: which route, its status and its classified reason. Never free text. */
  agent: Schema.optional(
    Schema.Struct({
      pathClass: Schema.Literals([
        "/sealant/launch",
        "/sealant/health",
        "/sealant/network",
        "/sealant/recover",
      ]),
      responseTail: Schema.String.pipe(
        Schema.decode(
          SchemaTransformation.transform({ decode: safeCommandTail, encode: (value) => value }),
        ),
      ),
      /** The agent's reason code (`recover-new-boot`, a bind refusal). */
      reason: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))),
      detail: Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_./,=+-]{1,256}$/))),
    }),
  ),
  /**
   * The readiness check that did not pass (`readiness`: an `agent-not-ready` that is retried, or
   * a `guest-failed` that is not), in the order the checks run. Never free text.
   */
  check: Schema.optional(
    Schema.Literals(["booted", "control-socket", "docker", "network", "handshake", "dns"]),
  ),
  /**
   * The tunnel's byte counters when its handshake was not verified (`check: handshake`): sent with
   * nothing received is a gateway the carrier's datagrams do not reach, or that never answers.
   */
  tunnel: Schema.optional(
    Schema.Struct({
      sentBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      receivedBytes: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
      /** Whether sealant's end of the carrier was attached. Not attached, nothing could flow. */
      carrierAttached: Schema.optional(Schema.Boolean),
    }),
  ),
  /** What the agent's health said went wrong inside the VM: the daemon or its Docker service. */
  guest: Schema.optional(
    Schema.Struct({
      service: Schema.Literals(["sealantd", "docker"]),
      exitCode: Schema.optional(Schema.NullOr(Schema.Int)),
      reason: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))),
      /**
       * The end of what sealantd printed before it exited, as the agent's health reports it: a boot
       * that fails before the control socket has nowhere else to say why. Bounded and redacted
       * ({@link safeGuestOutput}); absent when it printed nothing.
       */
      outputTail: Schema.optional(
        Schema.String.pipe(
          Schema.decode(
            SchemaTransformation.transform({ decode: safeGuestOutput, encode: (value) => value }),
          ),
        ),
      ),
    }),
  ),
  /** The authenticated control stream to sealantd: where it failed and who refused it, and why. */
  control: Schema.optional(
    Schema.Struct({
      /** The runtime client operation that failed (`open`, `health`, ...), or `probe` on its deadline. */
      operation: Schema.String.check(Schema.isPattern(/^[a-zA-Z]{1,32}$/)),
      /** HTTP status of a refused upgrade: the agent answers a daemon socket it cannot reach as 503. */
      status: Schema.optional(Schema.Int),
      /** The agent's classified reason, e.g. `control-unavailable`. Never free text. */
      reason: Schema.optional(Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/))),
      /** The daemon's own error code, when it answered with one. */
      daemonCode: Schema.optional(Schema.Int),
    }),
  ),
  command: Schema.optional(
    Schema.Struct({
      exitCode: Schema.NullOr(Schema.Int),
      timedOut: Schema.Boolean,
      stdoutTail: Schema.optional(
        Schema.String.pipe(
          Schema.decode(
            SchemaTransformation.transform({ decode: safeCommandTail, encode: (value) => value }),
          ),
        ),
      ),
      stderrTail: Schema.optional(
        Schema.String.pipe(
          Schema.decode(
            SchemaTransformation.transform({ decode: safeCommandTail, encode: (value) => value }),
          ),
        ),
      ),
    }),
  ),
});
export type BoatLaunchDiagnostic = typeof diagnosticSchema.Type;

/**
 * A launch diagnostic as an error's field: typed, and carried as it was built. Build one with
 * `boatLaunchDiagnostic`, which keeps only what is safe to show.
 */
export const BoatLaunchDiagnosticField = Schema.declare(
  (value: unknown): value is BoatLaunchDiagnostic => typeof value === "object" && value !== null,
);

/** Preserve deeper safe context through service wrappers, never an arbitrary exception or cause text. */
export const boatLaunchDiagnostic = (
  error: unknown,
  step: BoatLaunchDiagnostic["step"],
): BoatLaunchDiagnostic => {
  let current = error;
  for (let depth = 0; depth < 8; depth++) {
    const fields = Schema.decodeUnknownResult(
      Schema.Struct({
        diagnostic: Schema.optional(Schema.Unknown),
        cause: Schema.optional(Schema.Unknown),
      }),
    )(current);
    if (Result.isFailure(fields)) break;
    const known = Schema.decodeUnknownResult(diagnosticSchema)(fields.success.diagnostic);
    if (Result.isSuccess(known)) return known.success;
    if (fields.success.cause === undefined) break;
    current = fields.success.cause;
  }
  const named = Schema.decodeUnknownResult(
    Schema.Struct({
      _tag: Schema.optional(Schema.String),
      name: Schema.optional(Schema.String),
      code: Schema.optional(Schema.Unknown),
    }),
  )(current);
  const { _tag: tag, name } = Result.isSuccess(named) ? named.success : {};
  const classified = Schema.decodeUnknownResult(diagnosticSchema.fields.errorClass)(tag ?? name);
  const errorClass = Result.isSuccess(classified) ? classified.success : "unknown";
  // A daemon that answered with its own error: which operation it refused and its code, so the
  // launch says more than a class name. The daemon's message is free text and stays out.
  const refusal = Schema.decodeUnknownResult(
    Schema.Struct({
      _tag: Schema.Literal("SealantControlError"),
      operation: Schema.String,
      code: Schema.Int,
    }),
  )(current);
  const control = Result.isSuccess(refusal)
    ? Schema.decodeUnknownResult(diagnosticSchema.fields.control)({
        operation: refusal.success.operation,
        daemonCode: refusal.success.code,
      })
    : undefined;
  return Schema.decodeUnknownSync(diagnosticSchema)({
    step,
    errorClass,
    ...(control !== undefined && Result.isSuccess(control) && control.success !== undefined
      ? { control: control.success }
      : {}),
    ...(Result.isSuccess(named) && Schema.is(diagnosticSchema.fields.code)(named.success.code)
      ? { code: named.success.code }
      : {}),
    ...(current instanceof BoatApiError
      ? { provider: Schema.decodeUnknownSync(boatProviderFailureSchema)(current) }
      : {}),
  });
};

/** The steps of a launch's VM preparation, in the words a person reads, by what was waited on. */
const PREPARATION_WAIT: Partial<Record<BoatLaunchDiagnostic["step"], string>> = {
  "read-source": "Boat to read the workspace image",
  create: "Boat to accept the VM",
  discover: "Boat to list the VM",
  "observe-sandbox": "Boat to start the VM",
  "read-boot-id": "the VM's first command",
  "bind-exchange": "the VM to take its launch",
};
const STARTING_STATES: ReadonlySet<string> = new Set([
  "init",
  "provisioning",
  "provisioned",
  "cloning",
]);

/**
 * Why a launch failed, in words a person can act on, for a failure whose cause sealant knows; empty
 * otherwise. Only VM preparation running out of time is known so far (SLNT-1397): nothing was
 * started in the VM, so starting again is safe.
 */
export const boatLaunchReason = (diagnostic: BoatLaunchDiagnostic | undefined): string => {
  if (diagnostic?.errorClass !== "TimeoutError") return "";
  const waitingOn = PREPARATION_WAIT[diagnostic.step];
  if (waitingOn === undefined) return "";
  const state = diagnostic.sandboxState;
  const progress = [
    diagnostic.hydration?.phase,
    diagnostic.hydration?.percent === undefined ? undefined : `${diagnostic.hydration.percent} %`,
  ].filter((part) => part !== undefined);
  const where =
    state !== undefined && STARTING_STATES.has(state)
      ? `Boat was still starting this session's VM (it said "${state}")`
      : diagnostic.step === "observe-sandbox" && diagnostic.hydrated === false
        ? `Boat had started this session's VM but was still copying the workspace image onto it${
            progress.length === 0 ? "" : ` (${progress.join(", ")})`
          }`
        : `This session's VM was not ready: sealant was waiting for ${waitingOn}`;
  return `: ${where} when sealant stopped waiting after ${diagnostic.waitedSeconds ?? 120} s. Nothing ran in it yet, so starting the session again is safe; a second start of the same workspace image is usually quicker`;
};

/** This serialized allowlist survives the worker's errorMessage projection into the runtime row. */
export const boatLaunchSummary = (diagnostic: BoatLaunchDiagnostic | undefined): string =>
  diagnostic === undefined
    ? ""
    : `; diagnostic ${JSON.stringify(Schema.decodeUnknownSync(diagnosticSchema)(diagnostic))}`;
