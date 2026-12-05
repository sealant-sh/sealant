import { isDeepStrictEqual } from "node:util";

import type { CredentialCipher } from "@sealant/credentials";
import type { SealantDB } from "@sealant/db";
import {
  boatNetworkIntentSchema,
  boatRunLaunchPhase,
  boatWireGuardKeySchema,
  type BoatExecutionTarget,
} from "@sealant/validators";
import { Effect, Layer, Redacted, Schema } from "effect";

import {
  boatAgentNetworkResponseSchema,
  boatAgentNetworkStatusSchema,
  type BoatAgentNetworkRequest,
} from "../../agent-contract.js";
import { boatTunnelConnection } from "../../connection.js";
import * as BoatGuestAccessLayer from "../access/layer.js";
import { BoatGuestAccess } from "../access/service.js";
import {
  BoatExecutionError,
  attempt,
  bindingOf,
  withoutResources,
  type BoatGuestNetworkInput,
  type BoatTunnelConnection,
} from "../shared.js";
import type { BoatGuestTransportService } from "../transport.js";
import { BoatGuestNetwork } from "./service.js";

export const make: Effect.Effect<BoatGuestNetwork["Service"], never, BoatGuestAccess> = Effect.gen(
  function* () {
    const guest = yield* BoatGuestAccess;

    const isolate = Effect.fn("sealant.boat.isolate_network")(function* (
      target: BoatExecutionTarget,
      input: BoatGuestNetworkInput,
    ) {
      const run = yield* guest.loadTarget(target);
      if (
        !["installed", "issued", "running"].includes(boatRunLaunchPhase(run)) ||
        run.admissionOperationId === null ||
        // Frozen without a resource network: this guest is never given one.
        withoutResources(run)
      )
        return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
      const network = yield* attempt("invalid-input", () =>
        Schema.decodeUnknownSync(boatNetworkIntentSchema)(input.network),
      );
      if (network.epoch !== run.admissionEpoch || network.operationId !== run.admissionOperationId)
        return yield* Effect.fail(new BoatExecutionError({ code: "target-mismatch" }));
      const binding = bindingOf(run, target);
      const connection = yield* guest.access(run);
      // The tunnel is carried over the agent's `/sealant/tunnel`, the only way it is: the VM dials
      // nothing. An agent that does not say it can carry it (an image older than the carrier)
      // cannot be given a tunnel, and says so by name instead of failing at the handshake.
      const carried = yield* guest
        .call(connection, "network-status")
        .pipe(
          Effect.flatMap((status) =>
            attempt(
              "invalid-reply",
              () =>
                Schema.decodeUnknownSync(boatAgentNetworkStatusSchema)(
                  status.body,
                ).carriers?.includes("websocket") === true,
            ),
          ),
        );
      if (!carried)
        return yield* Effect.fail(
          new BoatExecutionError({
            code: "carrier-unavailable",
            diagnostic: {
              step: "readiness",
              errorClass: "BoatExecutionError",
              code: "carrier-unavailable",
              resourceOperation: "isolate-guest",
            },
          }),
        );
      const body = yield* attempt("invalid-input", () =>
        Redacted.make(
          JSON.stringify({
            format: "sealant-guest-network-v1",
            binding,
            private_key: Schema.decodeUnknownSync(boatWireGuardKeySchema)(
              Redacted.value(input.privateKey),
            ),
            public_key: Schema.decodeUnknownSync(boatWireGuardKeySchema)(input.publicKey),
            gateway_key: Schema.decodeUnknownSync(boatWireGuardKeySchema)(input.gatewayKey),
            carrier: "websocket",
            subnet: network.subnet,
          } satisfies BoatAgentNetworkRequest),
        ),
      );
      const reply = yield* guest.call(connection, "network", body);
      const receipt = yield* attempt("invalid-reply", () => {
        const parsed = Schema.decodeUnknownSync(boatAgentNetworkResponseSchema)(reply.body);
        if (!isDeepStrictEqual(parsed.binding, binding)) throw new Error();
        return { receipt: parsed.receipt, handshake: parsed.handshake, admission: "held" as const };
      });
      yield* guest.unchanged(run);
      return receipt;
    });
    const tunnel = Effect.fn("sealant.boat.get_tunnel_connection")(function* (
      target: BoatExecutionTarget,
    ) {
      const run = yield* guest.loadTarget(target);
      if (
        !["installed", "issued", "running"].includes(boatRunLaunchPhase(run)) ||
        run.admissionOperationId === null ||
        withoutResources(run)
      )
        return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
      const connection = yield* guest.access(run);
      return Redacted.make<BoatTunnelConnection>(
        boatTunnelConnection(connection.hosted, connection.bearer),
      );
    });
    return BoatGuestNetwork.of({ isolate, tunnel });
  },
);

/** Open assembly over a guest access a test brings. */
export const layerNoDeps: Layer.Layer<BoatGuestNetwork, never, BoatGuestAccess> = Layer.effect(
  BoatGuestNetwork,
  make,
);

/** Owns the guest access; the worker supplies cipher and transport. */
export const layer: Layer.Layer<
  BoatGuestNetwork,
  never,
  SealantDB | CredentialCipher | BoatGuestTransportService
> = layerNoDeps.pipe(Layer.provide(BoatGuestAccessLayer.layer));
