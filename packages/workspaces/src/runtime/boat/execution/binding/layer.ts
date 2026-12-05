import { constants, generateKeyPairSync, privateDecrypt, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type { CredentialCipher } from "@sealant/credentials";
import {
  BoatRunLaunchRepo,
  BoatRunLaunchRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  type SealantDB,
} from "@sealant/db";
import {
  boatExecutionTargetSchema,
  boatRunLaunchPhase,
  type BoatExecutionTarget,
} from "@sealant/validators";
import { Effect, Layer, Redacted, Schema } from "effect";

import { boatAgentBindReplySchema, type BoatAgentBindRequest } from "../../agent-contract.js";
import { BoatSecret } from "../../config.js";
import * as BoatGuestAccessLayer from "../access/layer.js";
import { BoatGuestAccess } from "../access/service.js";
import {
  BIND_PROOF_RETRIES,
  BoatExecutionError,
  attempt,
  bindingReceiptOf,
  bound,
  exchangeSchema,
  healthReply,
  identity,
  io,
} from "../shared.js";
import { BoatGuestTransportService } from "../transport.js";
import { BoatGuestBinding } from "./service.js";

export const make: Effect.Effect<
  BoatGuestBinding["Service"],
  never,
  BoatRunRepo | BoatRunLaunchRepo | BoatGuestAccess | BoatGuestTransportService
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const launches = yield* BoatRunLaunchRepo;
  const guest = yield* BoatGuestAccess;
  const transport = yield* BoatGuestTransportService;

  const exchange = Effect.fn("sealant.boat.exchange_binding")(function* (
    input: BoatExecutionTarget,
  ) {
    const target = yield* attempt("invalid-input", () =>
      Schema.decodeUnknownSync(boatExecutionTargetSchema)(input),
    );
    let stored = yield* runs.get(target.runId);
    if (stored === undefined)
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    if (!isDeepStrictEqual(stored.target, target))
      return yield* Effect.fail(new BoatExecutionError({ code: "target-mismatch" }));
    if (boatRunLaunchPhase(stored) === "none") {
      const key = yield* attempt("invalid-input", () =>
        generateKeyPairSync("rsa", {
          modulusLength: 3072,
          publicKeyEncoding: { type: "spki", format: "pem" },
          privateKeyEncoding: { type: "pkcs8", format: "pem" },
        }),
      );
      const reserved = { target, exchangeId: randomUUID() };
      const sealedExchange = yield* guest.seal(
        reserved,
        "exchange",
        Redacted.make({ privateKey: key.privateKey }),
      );
      // Another reservation that won is returned in its place: one exchange per run.
      stored = yield* launches.beginExchange(target, {
        exchangeId: reserved.exchangeId,
        publicKey: key.publicKey,
        sealedExchange,
      });
    }
    const run = yield* bound(stored);
    const phase = boatRunLaunchPhase(run);
    if (phase === "aborted")
      return yield* Effect.fail(new BoatExecutionError({ code: "invocation-held" }));
    if (phase !== "exchange") return bindingReceiptOf(target, run.exchangeId);
    if (run.sealedExchange === null || run.exchangePublicKey === null)
      return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
    const request: BoatAgentBindRequest = {
      format: "sealant-bootstrap-v1",
      identity: identity(target),
      boot_id: target.bootId,
      manifest_digest: target.manifestDigest,
      operation_id: run.exchangeId,
      public_key: run.exchangePublicKey,
    };
    const raw = yield* io(() => transport.bind(target, request), "bind-exchange");
    const reply = yield* attempt("invalid-reply", () => {
      const parsed = Schema.decodeUnknownSync(boatAgentBindReplySchema)(raw);
      if (
        !isDeepStrictEqual(parsed.identity, request.identity) ||
        parsed.boot_id !== target.bootId ||
        parsed.operation_id !== run.exchangeId
      )
        throw new Error();
      return parsed;
    });
    const key = yield* guest.open(run, "exchange", run.sealedExchange, exchangeSchema);
    const bearer = yield* attempt("invalid-reply", () => {
      const label = JSON.stringify([
        request.format,
        target.deploymentId,
        target.sandboxId,
        target.diskLineage,
        target.bootId,
        run.exchangeId,
        target.manifestDigest,
      ]);
      const plaintext = privateDecrypt(
        {
          key: Redacted.value(key).privateKey,
          padding: constants.RSA_PKCS1_OAEP_PADDING,
          oaepHash: "sha256",
          oaepLabel: Buffer.from(label),
        },
        Buffer.from(reply.ciphertext, "base64"),
      ).toString("utf8");
      if (!/^[a-f0-9]{64}$/.test(plaintext)) throw new Error();
      const parsed = BoatSecret.parse(plaintext);
      if (!parsed.ok) throw new Error();
      return parsed.value;
    });
    const hosted = yield* guest.hostedOf(target);
    // The bearer is proven end to end before it is sealed: the agent answers health to it (503
    // before a launch, as nothing is booted) and refuses any other bearer. Until the agent
    // listens, the proxy answers for it and the proof is tried again (`BIND_PROOF_RETRIES`).
    const health = yield* guest
      .call({ hosted, bearer }, "health")
      .pipe(Effect.flatMap(healthReply), Effect.retry(BIND_PROOF_RETRIES));
    yield* attempt("invalid-reply", () => {
      if (health.booted) throw new Error();
    });
    const sealedControl = yield* guest.seal(
      run,
      "control",
      Redacted.make({
        origin: hosted.origin,
        cookie: hosted.cookie.reveal(),
        bearer: bearer.reveal(),
      }),
    );
    yield* launches.sealControl(run.runId, run.exchangeId, sealedControl);
    return bindingReceiptOf(target, run.exchangeId);
  });
  const verifyBearer = Effect.fn("sealant.boat.verify_bearer")(function* (runId: string) {
    yield* guest.bearerOf(yield* guest.load(runId));
  });
  return BoatGuestBinding.of({ exchange, verifyBearer });
});

/** Open assembly for faithful test transports and repositories. */
export const layerNoDeps: Layer.Layer<
  BoatGuestBinding,
  never,
  BoatRunRepo | BoatRunLaunchRepo | BoatGuestAccess | BoatGuestTransportService
> = Layer.effect(BoatGuestBinding, make);

/** Owns its repositories and the guest access; the worker supplies cipher and transport. */
export const layer: Layer.Layer<
  BoatGuestBinding,
  never,
  SealantDB | CredentialCipher | BoatGuestTransportService
> = layerNoDeps.pipe(
  Layer.provide(
    Layer.mergeAll(
      BoatRunRepoLayer.layer,
      BoatRunLaunchRepoLayer.layer,
      BoatGuestAccessLayer.layer,
    ),
  ),
);
