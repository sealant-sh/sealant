import { randomUUID } from "node:crypto";

import { CredentialCipher } from "@sealant/credentials";
import { BoatTunnelRepo, type SealantDB, BoatTunnelRepoLayer } from "@sealant/db";
import {
  type BoatTunnelBinding,
  type BoatTunnelMaterial,
  type BoatTunnelReservation,
} from "@sealant/validators";
import { Effect, Layer } from "effect";

import {
  generateWireGuardKeyPair,
  sealTunnelKeyPairs,
  unsealTunnelKeyPairs,
} from "../../resource-tunnel/crypto.js";
import {
  type BoatTunnelCredentials,
  BoatTunnelCredentialsError,
  BoatTunnelCredentialsOwner,
} from "./service.js";

const context = (
  record: BoatTunnelReservation,
  material: Omit<BoatTunnelMaterial, "sealedKeys">,
) => ({
  format: "sealant-boat-tunnel-keys-v1",
  binding: record.binding,
  reservationId: record.reservationId,
  listenPort: record.listenPort,
  gatewayPublicKey: material.gatewayPublicKey,
  guestPublicKey: material.guestPublicKey,
});

const make: Effect.Effect<
  BoatTunnelCredentialsOwner["Service"],
  never,
  BoatTunnelRepo | CredentialCipher
> = Effect.gen(function* () {
  const repo = yield* BoatTunnelRepo;
  const cipher = yield* CredentialCipher;
  const prepare = Effect.fn("sealant.boat.prepare_tunnel_keys")(function* (
    binding: BoatTunnelBinding,
  ) {
    let record = yield* repo.reserve(binding, randomUUID());
    if (record.material === null) {
      const keys = yield* Effect.try({
        try: () => ({
          gateway: generateWireGuardKeyPair(),
          peer: generateWireGuardKeyPair(),
        }),
        catch: () => new BoatTunnelCredentialsError({ code: "keys-unavailable" }),
      });
      const material = {
        gatewayPublicKey: keys.gateway.publicKey,
        guestPublicKey: keys.peer.publicKey,
      };
      const sealedKeys = yield* sealTunnelKeyPairs({
        cipher,
        context: context(record, material),
        gateway: keys.gateway,
        peer: keys.peer,
      }).pipe(Effect.mapError((error) => new BoatTunnelCredentialsError({ code: error.code })));
      record = yield* repo.install(record, { ...material, sealedKeys });
    }
    const material = record.material;
    if (material === null)
      return yield* Effect.fail(new BoatTunnelCredentialsError({ code: "keys-unavailable" }));
    const opened = yield* unsealTunnelKeyPairs({
      cipher,
      sealedKeys: material.sealedKeys,
      expectedContext: context(record, material),
      expectedGatewayPublicKey: material.gatewayPublicKey,
      expectedPeerPublicKey: material.guestPublicKey,
    }).pipe(Effect.mapError((error) => new BoatTunnelCredentialsError({ code: error.code })));
    return {
      binding: record.binding,
      reservationId: record.reservationId,
      listenPort: record.listenPort,
      gateway: opened.gateway,
      guest: opened.peer,
    } satisfies BoatTunnelCredentials;
  });
  return BoatTunnelCredentialsOwner.of({ prepare });
});

/** Open assembly for faithful repository/cipher implementations. */
export const layerNoDeps: Layer.Layer<
  BoatTunnelCredentialsOwner,
  never,
  BoatTunnelRepo | CredentialCipher
> = Layer.effect(BoatTunnelCredentialsOwner, make);

/** Owns its repository; worker composition must supply PostgreSQL and the existing credential cipher. */
export const layer: Layer.Layer<BoatTunnelCredentialsOwner, never, SealantDB | CredentialCipher> =
  layerNoDeps.pipe(Layer.provide(BoatTunnelRepoLayer.layer));
