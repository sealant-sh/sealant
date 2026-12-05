/**
 * How sealant reaches a Boat run's guest: the bind exchange over Boat exec and the agent's routes
 * over Boat's hosted HTTPS. The only production transport; no provider upload or command receives
 * launch secrets.
 */
import { createPublicKey } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { RuntimeState } from "@sealant/runtime-protocol";
import type { BoatExecutionTarget } from "@sealant/validators";
import { Cause, Context, Effect, Redacted, Result, Schema } from "effect";

import { safeCommandTail } from "../../../images/boat/command-diagnostics.js";
import {
  SealantControlError,
  TransportError,
  type SealantError,
  type SealantRuntimeService,
} from "../../../sealantd/runtime/service.js";
import {
  BOAT_AGENT_BIND_REFUSALS,
  boatAgentRefusalSchema,
  type BoatAgentBindRequest,
} from "../agent-contract.js";
import type { BoatApi } from "../api.js";
import { BoatApiError, type BoatSecret, boatSandboxIdSchema, parseBoatUrl } from "../config.js";
import { boatControlConnection, type BoatHostedControl } from "../connection.js";
import { boatLaunchDiagnostic } from "../launch-diagnostics.js";
import {
  BoatExecutionError,
  bootstrapSchema,
  boatAgentFailureCode,
  boatAgentRoutes,
  identity,
  type BoatAgentReply,
  type BoatAgentRoute,
} from "./shared.js";

/** The agent's classified reason code (`{reason}`), never its free text. */
const agentReason = (tail: string): { reason?: string } => {
  try {
    const parsed = Schema.decodeUnknownResult(boatAgentRefusalSchema)(JSON.parse(tail));
    return Result.isSuccess(parsed) ? { reason: parsed.success.reason } : {};
  } catch {
    return {};
  }
};

/** Read a bounded failure prefix; cancel even an infinite or oversized response. */
const agentFailureTail = async (
  response: Response,
  redactions: readonly string[],
  body: Redacted.Redacted | undefined,
) => {
  const reader = response.body?.getReader();
  if (reader === undefined) return "";
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    while (size < 16_384) {
      const part = await reader.read();
      if (part.done) break;
      const bytes = Buffer.from(part.value).subarray(0, 16_384 - size);
      chunks.push(bytes);
      size += bytes.length;
    }
  } catch {
    // An interrupted failure body must not erase its HTTP status or the bytes already received.
  } finally {
    await reader.cancel().catch(() => {});
  }
  let text = Buffer.concat(chunks).toString("utf8");
  if (size === 16_384) {
    // Do not emit a token prefix cut in half by the byte bound.
    text = text.slice(0, Math.max(0, text.lastIndexOf("\n"))) + "\n[TRUNCATED_RESPONSE]";
  }
  const scrub = (value: unknown): void => {
    if (typeof value === "string" && value.length >= 8) text = text.split(value).join("[REDACTED]");
    else if (Array.isArray(value)) value.forEach(scrub);
    else if (value !== null && typeof value === "object") Object.values(value).forEach(scrub);
  };
  redactions.forEach(scrub);
  if (body !== undefined) {
    const raw = Redacted.value(body);
    scrub(raw);
    try {
      // A failed upstream may echo launch material, including the boot env and secret values.
      const request: unknown = JSON.parse(raw);
      scrub(request);
    } catch {
      // No raw request or parse error leaves this boundary.
    }
  }
  return safeCommandTail(text);
};

/** Public commands and hosted HTTPS only. Implementations must authenticate the exact provider target. */
export interface BoatGuestTransport {
  /** The bind exchange: `boat-bind.mjs` over Boat exec. A refusal is a typed `agent-refused`. */
  readonly bind: (target: BoatExecutionTarget, request: unknown) => Promise<unknown>;
  readonly host: (target: BoatExecutionTarget) => Promise<BoatHostedControl>;
  /** One authenticated agent request; the caller reads the statuses the route lists as answered. */
  readonly request: (
    access: BoatHostedControl,
    bearer: BoatSecret,
    route: BoatAgentRoute,
    body?: Redacted.Redacted,
    signal?: AbortSignal,
  ) => Promise<BoatAgentReply>;
  /** Round-trips daemon health through the agent's control relay. */
  readonly probe: (
    access: BoatHostedControl,
    bearer: BoatSecret,
  ) => Effect.Effect<BoatDaemonReady, BoatExecutionError>;
}

/** Safe daemon observation. The generated runtime ID is correlated by the surrounding reads. */
export interface BoatDaemonReady {
  readonly runtimeId: string;
  readonly healthy: boolean;
}

/** The daemon probe's cause, as the runtime client classified it, kept for the runtime row. */
export const boatControlFailure = (error: SealantError | Cause.TimeoutError) =>
  new BoatExecutionError({
    code: "transport-unavailable",
    diagnostic: {
      step: "readiness",
      code: "transport-unavailable",
      ...(Cause.isTimeoutError(error)
        ? { errorClass: "TimeoutError", control: { operation: "probe" } }
        : error instanceof TransportError
          ? {
              errorClass: "TransportError",
              control: {
                operation: error.operation,
                ...(error.status === undefined ? {} : { status: error.status }),
                ...(error.reason === undefined ? {} : { reason: error.reason }),
              },
            }
          : error instanceof SealantControlError
            ? {
                errorClass: "SealantControlError",
                control: { operation: error.operation, daemonCode: error.code },
              }
            : { errorClass: "SealantUnexpectedError", control: { operation: error.operation } }),
    },
  });

/**
 * The one provider command sealant runs in a workspace VM: the bind exchange, with its public JSON
 * request as the only argument. Launch secrets never travel this way; they go over hosted HTTPS.
 */
export const boatGuestPublicCommand = (request: BoatAgentBindRequest) => {
  const raw = JSON.stringify(request);
  if (raw.length > 8192) throw new BoatExecutionError({ code: "invalid-input" });
  return `/usr/bin/sudo -n -- /opt/sealant/node /opt/sealant/boat-bind.mjs '${raw.replaceAll("'", "'\\''")}'`;
};

/** The only production transport: no provider upload or command receives launch secrets. */
export const createBoatGuestTransport = (
  api: Pick<BoatApi, "get" | "execute" | "hostControl">,
  runtime: SealantRuntimeService,
): BoatGuestTransport => {
  const verify = async (target: BoatExecutionTarget) => {
    const id = Schema.decodeUnknownSync(boatSandboxIdSchema)(target.sandboxId);
    const found = await api.get(id);
    if (!found.ok)
      throw new BoatExecutionError({
        code: "transport-unavailable",
        diagnostic: boatLaunchDiagnostic(found.error, "observe-sandbox"),
      });
    const expected = {
      "sealant-runtime": "boat",
      "sealant-deployment": target.deploymentId,
      "sealant-workspace": target.workspaceId,
      "sealant-run": target.runId,
      "sealant-instance": target.runtimeInstanceId,
      "sealant-attempt": target.launchAttemptId,
      "sealant-source": target.sourceId,
    };
    if (
      found.value.id !== id ||
      !Object.entries(expected).every(([key, value]) => found.value.labels?.[key] === value)
    )
      throw new BoatExecutionError({ code: "target-mismatch" });
    return id;
  };
  return {
    probe: (access, bearer) =>
      Effect.scoped(
        Effect.gen(function* () {
          const connection = boatControlConnection(access, bearer);
          const session = yield* runtime.connect({
            kind: "websocket",
            ...connection,
            auth: { bearerToken: bearer.reveal() },
          });
          const health = yield* session.health;
          return {
            runtimeId: health.runtimeId,
            healthy: health.state === RuntimeState.HEALTHY,
          };
        }),
      ).pipe(Effect.timeout(15_000), Effect.mapError(boatControlFailure)),
    bind: async (target, request) => {
      const id = await verify(target);
      const publicRequest = Schema.decodeUnknownResult(bootstrapSchema)(request);
      if (
        Result.isFailure(publicRequest) ||
        !isDeepStrictEqual(publicRequest.success.identity, identity(target)) ||
        publicRequest.success.boot_id !== target.bootId ||
        publicRequest.success.manifest_digest !== target.manifestDigest
      )
        throw new BoatExecutionError({ code: "invalid-input" });
      const key = createPublicKey(publicRequest.success.public_key);
      if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072)
        throw new BoatExecutionError({ code: "invalid-input" });
      const command = boatGuestPublicCommand(publicRequest.success);
      const result = await api.execute(id, command, { timeoutSeconds: 90 });
      if (!result.ok)
        throw new BoatExecutionError({
          code: "transport-unavailable",
          diagnostic: boatLaunchDiagnostic(result.error, "bind-exchange"),
        });
      if (
        result.value.timedOut ||
        result.value.exitCode !== 0 ||
        result.value.stdout.length > 65536
      ) {
        // The bind CLI's stderr is one reason code on a refusal; anything else is a lost exchange.
        const stderr = result.value.stderr.trim();
        const refusal = BOAT_AGENT_BIND_REFUSALS.find((reason) => reason === stderr);
        throw new BoatExecutionError({
          code: refusal === undefined ? "transport-unavailable" : "agent-refused",
          diagnostic: {
            step: "bind-exchange",
            errorClass: "BoatExecutionError",
            code: refusal === undefined ? "transport-unavailable" : "agent-refused",
            command: {
              exitCode: result.value.exitCode,
              timedOut: result.value.timedOut,
              stdoutTail: safeCommandTail(result.value.stdout),
              stderrTail: safeCommandTail(result.value.stderr),
            },
          },
        });
      }
      return JSON.parse(result.value.stdout);
    },
    host: async (target) => {
      const result = await api.hostControl(await verify(target));
      if (!result.ok)
        throw new BoatExecutionError({
          code: "transport-unavailable",
          diagnostic: boatLaunchDiagnostic(result.error, "host-agent"),
        });
      return result.value;
    },
    request: async (access, bearer, route, body, signal) => {
      const origin = parseBoatUrl(access.origin);
      if (!origin.ok || origin.value.href !== `${access.origin}/`)
        throw new BoatExecutionError({ code: "invalid-input" });
      const { method, pathClass, budgetMs, answered } = boatAgentRoutes[route];
      let response: Response;
      try {
        response = await fetch(`${access.origin}${pathClass}`, {
          method,
          redirect: "error",
          // The route's own budget always applies; the caller's signal (an interrupted fiber)
          // ends the request sooner. `Effect.tryPromise` always hands a signal, so a fallback to
          // the budget would never apply.
          signal:
            signal === undefined
              ? AbortSignal.timeout(budgetMs)
              : AbortSignal.any([signal, AbortSignal.timeout(budgetMs)]),
          headers: {
            Cookie: `_port_auth=${access.cookie.reveal()}`,
            Authorization: `Bearer ${bearer.reveal()}`,
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          ...(body === undefined ? {} : { body: Redacted.value(body) }),
        });
      } catch (error) {
        throw new BoatExecutionError({
          code: "transport-unavailable",
          diagnostic: {
            ...boatLaunchDiagnostic(
              new BoatApiError({
                operation: `agent-${route}`,
                status: null,
                code: "transport_error",
                cause: error,
              }),
              "agent-request",
            ),
            agent: { pathClass, responseTail: "" },
          },
        });
      }
      if (!answered.includes(response.status)) {
        const responseTail = await agentFailureTail(
          response,
          [access.cookie.reveal(), bearer.reveal()],
          body,
        );
        const reason = agentReason(responseTail);
        const code = boatAgentFailureCode(response.status);
        throw new BoatExecutionError({
          code,
          diagnostic: {
            step: "agent-request",
            errorClass: "BoatExecutionError",
            code,
            provider: { operation: `agent-${route}`, status: response.status, causeClass: null },
            agent: { pathClass, responseTail, ...reason },
          },
        });
      }
      const reader = response.body?.getReader();
      if (reader === undefined) throw new BoatExecutionError({ code: "invalid-reply" });
      let raw = "";
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          raw += Buffer.from(part.value).toString("utf8");
          if (raw.length > 65536) throw new BoatExecutionError({ code: "invalid-reply" });
        }
        return { status: response.status, body: JSON.parse(raw) };
      } catch (error) {
        if (error instanceof BoatExecutionError) throw error;
        // The route lists 503 as answered because the agent's health is a JSON 503 before a
        // launch; a 5xx that is not JSON is the hosted proxy's own (its VM booting, the agent's
        // port not open yet), not an answer: the VM is not ready, and the same request is retried.
        const code = boatAgentFailureCode(response.status);
        if (code === "agent-not-ready")
          throw new BoatExecutionError({
            code,
            diagnostic: {
              step: "agent-request",
              errorClass: "BoatExecutionError",
              code,
              provider: { operation: `agent-${route}`, status: response.status, causeClass: null },
              agent: { pathClass, responseTail: "" },
            },
          });
        throw new BoatExecutionError({
          code: "invalid-reply",
          diagnostic: {
            ...boatLaunchDiagnostic(
              new BoatApiError({
                operation: `agent-${route}`,
                status: response.status,
                code: "invalid_reply",
                cause: error,
              }),
              "agent-request",
            ),
            agent: { pathClass, responseTail: "" },
          },
        });
      } finally {
        await reader.cancel().catch(() => {});
      }
    },
  };
};

/** This layer is deliberately absent from ordinary runtime registration until isolation and custody land. */
export class BoatGuestTransportService extends Context.Service<
  BoatGuestTransportService,
  BoatGuestTransport
>()("@sealant/workspaces/runtime/boat/execution/transport/BoatGuestTransportService") {}
