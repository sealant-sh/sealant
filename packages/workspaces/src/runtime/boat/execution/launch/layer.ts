import { randomUUID } from "node:crypto";

import type { CredentialCipher } from "@sealant/credentials";
import { BoatRunLaunchRepo, BoatRunLaunchRepoLayer, type SealantDB } from "@sealant/db";
import {
  boatRunLaunchPhase,
  type BoatExecutionTarget,
  type BoatRunIsolation,
} from "@sealant/validators";
import { Effect, Layer, Redacted, Result, Schema } from "effect";

import { AGENT_HEALTH_ROUTE, agentLaunchResponseSchema } from "../../../microvm/agent-contract.js";
import {
  BOAT_AGENT_NETWORK_ROUTE,
  boatAgentNetworkStatusSchema,
  boatAgentRefusalSchema,
} from "../../agent-contract.js";
import { boatGuestOutput, type BoatLaunchDiagnostic } from "../../launch-diagnostics.js";
import * as BoatGuestAccessLayer from "../access/layer.js";
import { BoatGuestAccess } from "../access/service.js";
import {
  BoatExecutionError,
  attempt,
  boatLaunchRequest,
  bound,
  canonical,
  envelopeSchema,
  healthReply,
  isolationReceiptOf,
  sha256,
  withoutResources,
  type BoatLaunchMaterial,
} from "../shared.js";
import { BoatGuestTransportService } from "../transport.js";
import { BoatGuestLaunch } from "./service.js";

/** A readiness check that has not passed: the check it is, and the tunnel's counters if any. */
type Check = NonNullable<BoatLaunchDiagnostic["check"]>;
// Every readiness failure names the check that did not pass (`check`): what is retried until the
// VM is ready (`agent-not-ready`) and what is lost for good (`guest-failed`) read the same way.
const notReady = (
  pathClass: NonNullable<BoatLaunchDiagnostic["agent"]>["pathClass"],
  check: Check,
  tunnel?: BoatLaunchDiagnostic["tunnel"],
) =>
  new BoatExecutionError({
    code: "agent-not-ready",
    diagnostic: {
      step: "readiness",
      errorClass: "BoatExecutionError",
      code: "agent-not-ready",
      check,
      agent: { pathClass, responseTail: "" },
      ...(tunnel === undefined ? {} : { tunnel }),
    },
  });
const guestFailure = (failed: NonNullable<BoatLaunchDiagnostic["guest"]>, check?: Check) =>
  new BoatExecutionError({
    code: "guest-failed",
    diagnostic: {
      step: "readiness",
      errorClass: "BoatExecutionError",
      code: "guest-failed",
      ...(check === undefined ? {} : { check }),
      guest: failed,
    },
  });

export const make: Effect.Effect<
  BoatGuestLaunch["Service"],
  never,
  BoatRunLaunchRepo | BoatGuestAccess | BoatGuestTransportService
> = Effect.gen(function* () {
  const launches = yield* BoatRunLaunchRepo;
  const guest = yield* BoatGuestAccess;
  const transport = yield* BoatGuestTransportService;

  const stage = Effect.fn("sealant.boat.stage_launch")(function* (
    id: string,
    payload: Redacted.Redacted<BoatLaunchMaterial>,
  ) {
    const run = yield* guest.load(id);
    const phase = boatRunLaunchPhase(run);
    if (phase === "exchange" || phase === "aborted")
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    if (phase !== "control") return;
    const material = yield* attempt("invalid-input", () => {
      const value = Schema.decodeUnknownSync(envelopeSchema)(Redacted.value(payload));
      if (
        new Set(value.pins.credentialVersions.map((pin) => pin.id)).size !==
          value.pins.credentialVersions.length ||
        new Set(value.pins.dotfiles.map((pin) => pin.name)).size !== value.pins.dotfiles.length
      )
        throw new Error();
      return value;
    });
    const sealedLaunch = yield* guest.seal(run, "admission", Redacted.make(material));
    yield* launches.stage(id, {
      epoch: 1,
      operationId: randomUUID(),
      digest: sha256(canonical(material)),
      docker: material.docker,
      sealedLaunch,
    });
  });
  const launch = Effect.fn("sealant.boat.push_launch")(function* (id: string) {
    let run = yield* guest.load(id);
    const phase = boatRunLaunchPhase(run);
    if (phase === "held")
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    if (phase !== "installed" && phase !== "issued" && phase !== "running")
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    if (run.isolation === null)
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    // The agent's launch record is durable per boot: an acknowledged launch is the one it adopted.
    if (phase === "running") return "running" as const;
    // Issuing and fencing compete on the row: once fenced, no push is ever issued.
    if (phase === "installed") run = yield* bound(yield* launches.issueLaunch(id));
    if (run.sealedLaunch === null)
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    const material = yield* guest.openMaterial(run, run.sealedLaunch);
    const connection = yield* guest.access(run);
    const body = boatLaunchRequest(
      Redacted.value(material),
      run.target.runId,
      connection.bearer.reveal(),
    );
    const reply = yield* guest.call(connection, "launch", Redacted.make(JSON.stringify(body)));
    if (reply.status === 409) {
      // The agent's "already booted" is this launch, accepted by an earlier push whose reply was
      // lost: adopted, never pushed again. A `{reason}` is no such answer (today's agent refuses
      // no launch that way), so it is never adopted as one.
      if (Result.isSuccess(Schema.decodeUnknownResult(boatAgentRefusalSchema)(reply.body)))
        return yield* Effect.fail(new BoatExecutionError({ code: "invalid-reply" }));
    } else {
      yield* attempt("invalid-reply", () =>
        Schema.decodeUnknownSync(agentLaunchResponseSchema)(reply.body),
      );
    }
    yield* launches.acceptLaunch(id);
    return "running" as const;
  });
  const recordIsolation = Effect.fnUntraced(function* (
    target: BoatExecutionTarget,
    receipts: BoatRunIsolation,
  ) {
    const run = yield* guest.loadTarget(target);
    yield* launches.isolate(run.runId, receipts);
  });
  const readiness = Effect.fn("sealant.boat.check_readiness")(function* (
    target: BoatExecutionTarget,
  ) {
    const run = yield* guest.loadTarget(target);
    if (boatRunLaunchPhase(run) !== "running" || run.isolation === null || run.docker === null)
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    const docker = run.docker;
    const connection = yield* guest.access(run);
    // 1. The agent: the daemon it started is up with its control socket, and Docker when asked.
    const health = yield* guest.call(connection, "health");
    const observed = yield* healthReply(health);
    if (observed.daemonExit !== undefined) {
      const output = observed.daemonExit.output;
      return yield* Effect.fail(
        guestFailure({
          service: "sealantd",
          exitCode: observed.daemonExit.code,
          ...(output === undefined
            ? {}
            : { outputTail: boatGuestOutput(output, yield* guest.launchSecrets(run, connection)) }),
        }),
      );
    }
    if (docker && !("version" in observed))
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-reply" }));
    if ("version" in observed && observed.services.docker.status === "failed")
      return yield* Effect.fail(
        guestFailure(
          {
            service: "docker",
            exitCode: observed.services.docker.code,
            reason: observed.services.docker.reason,
            ...(observed.services.docker.output === undefined
              ? {}
              : {
                  outputTail: boatGuestOutput(
                    observed.services.docker.output,
                    yield* guest.launchSecrets(run, connection),
                  ),
                }),
          },
          "docker",
        ),
      );
    if (!observed.booted) return yield* Effect.fail(notReady(AGENT_HEALTH_ROUTE, "booted"));
    if (!observed.controlSocket)
      return yield* Effect.fail(notReady(AGENT_HEALTH_ROUTE, "control-socket"));
    if (docker && !("version" in observed && observed.services.docker.status === "ready"))
      return yield* Effect.fail(notReady(AGENT_HEALTH_ROUTE, "docker"));
    // 3. The daemon itself, through the agent's authenticated control relay.
    const probeDaemon = Effect.gen(function* () {
      const daemon = yield* transport.probe(connection.hosted, connection.bearer);
      if (!daemon.healthy || !/^rt_[a-zA-Z0-9_-]+$/.test(daemon.runtimeId))
        return yield* Effect.fail(new BoatExecutionError({ code: "invalid-reply" }));
      yield* guest.unchanged(run);
      return daemon.runtimeId;
    });
    // A run without resources has no tunnel: nothing to shake hands with and no resolver of ours.
    if (withoutResources(run))
      return {
        runtimeId: yield* probeDaemon,
        bootId: target.bootId,
        isolationReceipt: isolationReceiptOf(run, target),
        handshake: "none" as const,
        dns: "none" as const,
        admission: "held" as const,
      };
    // 2. The tunnel: the gateway shook hands and its resolver answers over UDP and TCP.
    const network = yield* guest.call(connection, "network-status");
    const tunnel = yield* attempt("invalid-reply", () =>
      Schema.decodeUnknownSync(boatAgentNetworkStatusSchema)(network.body),
    );
    if (!tunnel.configured)
      return yield* Effect.fail(notReady(BOAT_AGENT_NETWORK_ROUTE, "network"));
    if (tunnel.handshake !== "verified")
      return yield* Effect.fail(
        notReady(
          BOAT_AGENT_NETWORK_ROUTE,
          "handshake",
          tunnel.transfer === undefined && tunnel.carrier_attached === undefined
            ? undefined
            : {
                ...(tunnel.transfer === undefined
                  ? {}
                  : { sentBytes: tunnel.transfer.sent, receivedBytes: tunnel.transfer.received }),
                ...(tunnel.carrier_attached === undefined
                  ? {}
                  : { carrierAttached: tunnel.carrier_attached }),
              },
        ),
      );
    if (tunnel.dns !== "udp-and-tcp")
      return yield* Effect.fail(notReady(BOAT_AGENT_NETWORK_ROUTE, "dns"));
    return {
      runtimeId: yield* probeDaemon,
      bootId: target.bootId,
      isolationReceipt: isolationReceiptOf(run, target),
      handshake: "verified" as const,
      dns: "udp-and-tcp" as const,
      admission: "held" as const,
    };
  });
  const hold = Effect.fn("sealant.boat.hold_launch")(function* (target: BoatExecutionTarget) {
    const run = yield* guest.loadTarget(target);
    const phase = boatRunLaunchPhase(run);
    if (phase === "held") return;
    // An issued launch whose reply never came is fenced too: sealant never pushes it again, and the
    // agent only ever adopts a launch it already recorded (audit S5).
    if (phase !== "running" && phase !== "issued")
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    yield* launches.fence(run.runId);
  });
  return BoatGuestLaunch.of({ stage, recordIsolation, launch, readiness, hold });
});

/** Open assembly for faithful test transports and repositories. */
export const layerNoDeps: Layer.Layer<
  BoatGuestLaunch,
  never,
  BoatRunLaunchRepo | BoatGuestAccess | BoatGuestTransportService
> = Layer.effect(BoatGuestLaunch, make);

/** Owns its repository and the guest access; the worker supplies cipher and transport. */
export const layer: Layer.Layer<
  BoatGuestLaunch,
  never,
  SealantDB | CredentialCipher | BoatGuestTransportService
> = layerNoDeps.pipe(
  Layer.provide(Layer.mergeAll(BoatRunLaunchRepoLayer.layer, BoatGuestAccessLayer.layer)),
);
