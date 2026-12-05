import { isDeepStrictEqual } from "node:util";

import type { CredentialCipher } from "@sealant/credentials";
import { BoatRunRepo, BoatRunRepoLayer, type SealantDB } from "@sealant/db";
import { boatRunLaunchPhase, type BoatExecutionTarget } from "@sealant/validators";
import { Effect, Layer, Redacted, Schema } from "effect";

import { safeCommandTail } from "../../../../images/boat/command-diagnostics.js";
import type { SealantTarget } from "../../../../sealantd/runtime/service.js";
import { AGENT_RECOVER_CONTRACT_VERSION } from "../../../microvm/agent-contract.js";
import {
  BOAT_AGENT_RECOVER_REFUSALS,
  boatAgentRecoverResponseSchema,
} from "../../agent-contract.js";
import { boatControlConnection } from "../../connection.js";
import { boatGuestOutput } from "../../launch-diagnostics.js";
import * as BoatGuestAccessLayer from "../access/layer.js";
import { BoatGuestAccess } from "../access/service.js";
import { BoatExecutionError, attempt, bound, healthReply, refusal } from "../shared.js";
import type { BoatGuestTransportService } from "../transport.js";
import { BoatGuestControl } from "./service.js";

export const make: Effect.Effect<
  BoatGuestControl["Service"],
  never,
  BoatRunRepo | BoatGuestAccess
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const guest = yield* BoatGuestAccess;

  const control = Effect.fn("sealant.boat.get_control_connection")(function* (
    target: BoatExecutionTarget,
  ) {
    const run = yield* guest.loadTarget(target);
    const phase = boatRunLaunchPhase(run);
    if (phase !== "running" && phase !== "held")
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    const connection = yield* guest.controlAccess(run);
    return Redacted.make<SealantTarget>({
      kind: "websocket",
      ...boatControlConnection(connection.hosted, connection.bearer),
      auth: { bearerToken: connection.bearer.reveal() },
    });
  });
  const recover = Effect.fn("sealant.boat.recover_executor")(function* (
    target: BoatExecutionTarget,
    secretEnv: Redacted.Redacted<Readonly<Record<string, string>>>,
  ) {
    const run = yield* guest.loadTarget(target);
    if (boatRunLaunchPhase(run) !== "held" || run.isolation === null)
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    // The capture token travels with the recovery: a recovery boot without it could ship nothing.
    const token = Redacted.value(secretEnv)["SEALANT_CAPTURE_TOKEN"];
    if (token === undefined || token.length === 0)
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    const connection = yield* guest.access(run);
    const reply = yield* guest.call(
      connection,
      "recover",
      Redacted.make(
        JSON.stringify({
          version: AGENT_RECOVER_CONTRACT_VERSION,
          runId: target.runId,
          // The agent takes exactly the capture token, whatever else the sweep handed over.
          secretEnvJson: JSON.stringify({ SEALANT_CAPTURE_TOKEN: token }),
        }),
      ),
    );
    if (reply.status === 409)
      return yield* Effect.fail(refusal("recover", reply, BOAT_AGENT_RECOVER_REFUSALS));
    const outcome = yield* attempt("invalid-reply", () =>
      Schema.decodeUnknownSync(boatAgentRecoverResponseSchema)(reply.body),
    );
    yield* guest.unchanged(run);
    if (outcome.outcome === "running") return "running" as const;
    if (outcome.outcome === "restarted") return "restarted" as const;
    return {
      outcome: "nothing-to-save" as const,
      basis: outcome.basis,
      ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
    };
  });
  const daemon = Effect.fn("sealant.boat.observe_daemon")(function* (target: BoatExecutionTarget) {
    const stored = yield* runs.get(target.runId);
    if (stored === undefined)
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    if (!isDeepStrictEqual(stored.target, target))
      return yield* Effect.fail(new BoatExecutionError({ code: "target-mismatch" }));
    const phase = boatRunLaunchPhase(stored);
    // Fenced before any launch push: nothing was ever started on the VM.
    if (phase === "aborted") return { kind: "never-launched" } as const;
    if (phase !== "running" && phase !== "held") return { kind: "unasked" } as const;
    const run = yield* bound(stored);
    const connection = yield* guest.access(run);
    const observed = yield* guest.call(connection, "health").pipe(Effect.flatMap(healthReply));
    if (observed.daemonExit !== undefined) {
      const output = observed.daemonExit.output;
      return {
        kind: "exited" as const,
        exitCode: observed.daemonExit.code,
        // The guest's word: only a signal's name is repeated.
        signal:
          observed.daemonExit.signal === null ||
          /^SIG[A-Z0-9]{1,12}$/.test(observed.daemonExit.signal)
            ? observed.daemonExit.signal
            : "unrecognized",
        // The agent removes the launch's secrets itself; the bearer is removed again here.
        ...(output === undefined
          ? {}
          : { output: safeCommandTail(boatGuestOutput(output, [connection.bearer.reveal()])) }),
      };
    }
    return { kind: observed.booted ? "up" : "not-booted" } as const;
  });
  return BoatGuestControl.of({ control, daemon, recover });
});

/** Open assembly for faithful test transports and repositories. */
export const layerNoDeps: Layer.Layer<BoatGuestControl, never, BoatRunRepo | BoatGuestAccess> =
  Layer.effect(BoatGuestControl, make);

/** Owns its reads of the run and the guest access; the worker supplies cipher and transport. */
export const layer: Layer.Layer<
  BoatGuestControl,
  never,
  SealantDB | CredentialCipher | BoatGuestTransportService
> = layerNoDeps.pipe(
  Layer.provide(Layer.mergeAll(BoatRunRepoLayer.layer, BoatGuestAccessLayer.layer)),
);
