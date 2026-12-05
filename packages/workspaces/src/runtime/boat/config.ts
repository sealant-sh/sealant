import { inspect } from "node:util";

import { nativeBuildOwnershipSchema, type NativeBuildOwnership } from "@sealant/validators";
import { StrictStruct, Uuid } from "@sealant/validators/schema";
import { Effect, Option, Result, Schema } from "effect";

import { boatFailureSchema, boatNoAnswer, type BoatFailure } from "./failure.js";

const causeClassSchema = Schema.Literals([
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_ABORTED",
  "ECONNRESET",
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ABORT_ERR",
  "AbortError",
  "TimeoutError",
  "TypeError",
  "SyntaxError",
  "RangeError",
  "Error",
  "unknown",
]);
const providerCauseClass = (error: unknown): typeof causeClassSchema.Type => {
  let current = error;
  let name: typeof causeClassSchema.Type = "unknown";
  for (let depth = 0; depth < 8 && current !== undefined; depth++) {
    const parsed = Schema.decodeUnknownResult(
      Schema.Struct({
        code: Schema.optional(Schema.Unknown),
        name: Schema.optional(Schema.Unknown),
        cause: Schema.optional(Schema.Unknown),
      }),
    )(current);
    if (Result.isFailure(parsed)) break;
    const code = Schema.decodeUnknownResult(causeClassSchema)(parsed.success.code);
    if (Result.isSuccess(code)) return code.success;
    const classified = Schema.decodeUnknownResult(causeClassSchema)(parsed.success.name);
    if (Result.isSuccess(classified)) name = classified.success;
    current = parsed.success.cause;
  }
  return name;
};

/** Only approved operation/status/class fields may leave the HTTP boundary, never exception text. */
export const boatProviderFailureSchema = Schema.Struct({
  operation: Schema.Literals([
    "create",
    "discover",
    "get",
    "execute",
    "commandStatus",
    "stopCommand",
    "writeFile",
    "uploadUrl",
    "uploadFile",
    "host",
    "stop",
    "resume",
    "deleteSandbox",
    "getDeletion",
    "saveSnapshot",
    "getSnapshot",
    "deleteSnapshot",
    "agent-launch",
    "agent-health",
    "agent-network",
    "agent-network-status",
    "agent-recover",
    "unknown",
  ]).pipe(
    // An operation this build does not know reads as `unknown`, never as a refusal of the failure.
    Schema.catchDecoding(() => Effect.succeed(Option.some("unknown" as const))),
    Schema.withDecodingDefault(Effect.succeed("unknown" as const)),
  ),
  status: Schema.NullOr(
    Schema.Int.check(Schema.isGreaterThanOrEqualTo(100), Schema.isLessThanOrEqualTo(599)),
  ),
  causeClass: Schema.NullOr(causeClassSchema),
  /** Why Boat refused, or did not answer: the kind and Boat's own code, message and request id. */
  boat: Schema.optional(boatFailureSchema),
});
export type BoatProviderFailure = typeof boatProviderFailureSchema.Type;

/** Codes for a call Boat did not answer, or answered with a reply sealant cannot read. */
const NO_ANSWER_CODES = new Set(["transport_error", "invalid_response"]);

export class BoatApiError extends Schema.TaggedError<BoatApiError>()("BoatApiError", {
  operation: Schema.String,
  status: Schema.NullOr(Schema.Number),
  code: Schema.String,
  /** The class of what failed underneath (a socket reset, a timeout), never its text. */
  causeClass: Schema.NullOr(causeClassSchema),
  /**
   * Boat's reason, when the call reached Boat (or tried to): set for every refusal Boat answered
   * and for a call it did not answer. Absent for a request sealant refused itself before sending.
   */
  boat: Schema.optional(boatFailureSchema),
}) {
  /** `cause` is classified (`causeClass`) and not kept: its text may carry what Boat sent. */
  constructor(props: {
    readonly operation: string;
    readonly status: number | null;
    readonly code: string;
    readonly cause?: unknown;
    readonly boat?: BoatFailure | undefined;
  }) {
    const boat =
      props.boat ??
      (NO_ANSWER_CODES.has(props.code) ? boatNoAnswer(props.operation, props.status) : undefined);
    super({
      operation: props.operation,
      status: props.status,
      code: props.code,
      causeClass: props.cause === undefined ? null : providerCauseClass(props.cause),
      ...(boat === undefined ? {} : { boat }),
    });
  }

  override get message(): string {
    const { operation, status, code, causeClass, boat } = this;
    return `Boat request failed during ${operation}: ${code}${status === null ? "" : ` (HTTP ${status})`}${causeClass === null ? "" : `; cause ${causeClass}`}${boat === undefined ? "" : `; ${boat.kind}${boat.requestId === undefined ? "" : ` (${boat.requestId})`}`}`;
  }
}

export type BoatResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly error: BoatApiError };

export class BoatSecret {
  readonly #value: string;

  private constructor(value: string) {
    this.#value = value;
  }

  static parse(value: unknown): BoatResult<BoatSecret> {
    if (typeof value !== "string" || !/^[A-Za-z0-9._~-]{16,4096}$/.test(value)) {
      return {
        ok: false,
        error: new BoatApiError({
          operation: "credential",
          status: null,
          code: "invalid_credential",
        }),
      };
    }
    return { ok: true, value: new BoatSecret(value) };
  }

  reveal(): string {
    return this.#value;
  }

  toJSON(): string {
    return "[REDACTED]";
  }

  toString(): string {
    return "[REDACTED]";
  }

  [inspect.custom](): string {
    return "[REDACTED]";
  }
}

export const boatSandboxIdSchema = Schema.String.check(
  Schema.isPattern(/^bx_[23456789abcdefghjkmnpqrstuvwxyz]{8}$/),
).pipe(Schema.brand("BoatSandboxId"));
export type BoatSandboxId = typeof boatSandboxIdSchema.Type;
export const boatDeletionIdSchema = Schema.String.check(
  Schema.isPattern(/^bdop_[a-f0-9]{32}$/),
).pipe(Schema.brand("BoatDeletionId"));
export type BoatDeletionId = typeof boatDeletionIdSchema.Type;
/** Snapshot names are provider handles, independent of source sandbox lifetime. */
export const boatSnapshotNameSchema = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{0,62}$/),
).pipe(Schema.brand("BoatSnapshotName"));
export type BoatSnapshotName = typeof boatSnapshotNameSchema.Type;

const ownershipValueSchema = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(256),
  Schema.isPattern(/^[^\p{Cc}]+$/u),
  Schema.makeFilter((value) => Buffer.byteLength(value, "utf8") <= 256 || "Invalid input"),
);
const ownershipSchema = Schema.Struct({
  deploymentId: ownershipValueSchema.pipe(Schema.brand("BoatDeploymentId")),
  workspaceId: ownershipValueSchema.pipe(Schema.brand("BoatWorkspaceId")),
  runId: ownershipValueSchema.pipe(Schema.brand("BoatRunId")),
  runtimeInstanceId: ownershipValueSchema.pipe(Schema.brand("BoatRuntimeInstanceId")),
  launchAttemptId: ownershipValueSchema.pipe(Schema.brand("BoatLaunchAttemptId")),
  sourceId: ownershipValueSchema.pipe(Schema.brand("BoatSourceId")),
});

/** Exact allocation identity. Parsing enforces Boat's 256-byte label value limit. */
export class BoatOwnership {
  /** Deployment that owns the allocation, independent of a reconciler claim. */
  readonly deploymentId;
  /** Workspace whose disk this allocation holds. */
  readonly workspaceId;
  /** Durable execution record, unchanged by provider retries. */
  readonly runId;
  /** Runtime instance reserved by the durable executor owner. */
  readonly runtimeInstanceId;
  /** Launch attempt reserved before issuing create. */
  readonly launchAttemptId;
  /** Exact source artifact identity recorded by the executor owner. */
  readonly sourceId;

  private constructor(identity: typeof ownershipSchema.Type) {
    this.deploymentId = identity.deploymentId;
    this.workspaceId = identity.workspaceId;
    this.runId = identity.runId;
    this.runtimeInstanceId = identity.runtimeInstanceId;
    this.launchAttemptId = identity.launchAttemptId;
    this.sourceId = identity.sourceId;
    Object.freeze(this);
  }

  /** Invalid identities fail before any provider request. */
  static parse(input: unknown): BoatResult<BoatOwnership> {
    const parsed = Schema.decodeUnknownResult(ownershipSchema)(input);
    return Result.isSuccess(parsed)
      ? { ok: true, value: new BoatOwnership(parsed.success) }
      : {
          ok: false,
          error: new BoatApiError({
            operation: "ownership",
            status: null,
            code: "invalid_ownership",
          }),
        };
  }
}

/** Immutable scratch ownership, without invented run or runtime-instance identities. */
export class BoatBuildOwnership {
  private constructor(
    readonly owner: string,
    readonly reservation: NativeBuildOwnership,
  ) {}

  /** Parse durable ownership before creating or discovering scratch allocations. */
  static parse(input: unknown): BoatResult<BoatBuildOwnership> {
    const parsed = Schema.decodeUnknownResult(
      Schema.Struct({ owner: Uuid, reservation: nativeBuildOwnershipSchema }),
    )(input);
    return Result.isSuccess(parsed)
      ? {
          ok: true,
          value: new BoatBuildOwnership(parsed.success.owner, parsed.success.reservation),
        }
      : {
          ok: false,
          error: new BoatApiError({
            operation: "ownership",
            status: null,
            code: "invalid_build_ownership",
          }),
        };
  }
}

const lifetimeSchema = Schema.Union([
  StrictStruct({ kind: Schema.Literal("production-session") }),
  StrictStruct({
    kind: Schema.Literal("bounded"),
    ttlSeconds: Schema.optional(
      Schema.Int.check(Schema.isGreaterThanOrEqualTo(60), Schema.isLessThanOrEqualTo(1800)),
    ),
  }),
]);

/** Production never inherits the bounded caller's default of 900 seconds. */
export type BoatLifetime = typeof lifetimeSchema.Type;

/** Bounded TTL limits are local build/proof policy, not Boat API limits. */
export function parseBoatLifetime(input: unknown): BoatResult<number | null> {
  const parsed = Schema.decodeUnknownResult(lifetimeSchema)(input);
  if (Result.isFailure(parsed))
    return {
      ok: false,
      error: new BoatApiError({ operation: "lifetime", status: null, code: "invalid_lifetime" }),
    };
  return {
    ok: true,
    value:
      parsed.success.kind === "production-session"
        ? null
        : parsed.success.ttlSeconds === undefined
          ? 900
          : parsed.success.ttlSeconds,
  };
}

export const parseBoatUrl = (input: string): BoatResult<URL> => {
  try {
    const url = new URL(input);
    if (
      url.protocol !== "https:" ||
      !/^[a-z0-9-]+\.on\.boat\.dev$/.test(url.hostname) ||
      url.port !== "" ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== ""
    ) {
      return {
        ok: false,
        error: new BoatApiError({ operation: "url", status: null, code: "invalid_provider_url" }),
      };
    }
    return { ok: true, value: url };
  } catch {
    return {
      ok: false,
      error: new BoatApiError({ operation: "url", status: null, code: "invalid_provider_url" }),
    };
  }
};
