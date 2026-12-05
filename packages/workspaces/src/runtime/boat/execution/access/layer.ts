import { isDeepStrictEqual } from "node:util";

import { CredentialCipher } from "@sealant/credentials";
import { BoatRunRepo, BoatRunRepoLayer, type SealantDB } from "@sealant/db";
import type { BoatExecutionTarget, BoatRun } from "@sealant/validators";
import { StrictStruct } from "@sealant/validators/schema";
import { Clock, Effect, Layer, Redacted, Schema } from "effect";

import { BoatSecret } from "../../config.js";
import type { BoatHostedControl } from "../../connection.js";
import {
  BoatExecutionError,
  HOSTED_ACCESS_KEPT,
  HOSTED_ACCESS_REUSE_MS,
  attempt,
  bound,
  canonical,
  controlSchema,
  envelopeSchema,
  hostedKey,
  io,
  launchState,
  sha256,
  type BoatGuestConnection,
  type BoundRun,
  type SealContext,
} from "../shared.js";
import { BoatGuestTransportService } from "../transport.js";
import { BoatGuestAccess, type BoatGuestAccessService } from "./service.js";

export const make: Effect.Effect<
  BoatGuestAccess["Service"],
  never,
  BoatRunRepo | CredentialCipher | BoatGuestTransportService
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const cipher = yield* CredentialCipher;
  const transport = yield* BoatGuestTransportService;
  const seal = (record: SealContext, purpose: string, value: Redacted.Redacted<unknown>) =>
    cipher
      .encrypt(
        JSON.stringify({
          context: { target: record.target, exchangeId: record.exchangeId, purpose },
          value: Redacted.value(value),
        }),
      )
      .pipe(Effect.map((sealed) => sealed.sealed));
  const open: BoatGuestAccessService["open"] = (record, purpose, sealed, schema) =>
    cipher.decrypt(sealed).pipe(
      Effect.flatMap((raw) =>
        attempt("seal-context-mismatch", () => {
          const parsed = Schema.decodeUnknownSync(
            StrictStruct({ context: Schema.Unknown, value: schema }),
          )(JSON.parse(raw));
          if (
            !isDeepStrictEqual(parsed.context, {
              target: record.target,
              exchangeId: record.exchangeId,
              purpose,
            })
          )
            throw new Error();
          return Redacted.make(parsed.value);
        }),
      ),
    );
  const load = (id: string) => runs.get(id).pipe(Effect.flatMap(bound));
  const loadTarget = (target: BoatExecutionTarget) =>
    runs
      .get(target.runId)
      .pipe(
        Effect.flatMap((run) =>
          run === undefined
            ? Effect.fail(new BoatExecutionError({ code: "invalid-input" }))
            : isDeepStrictEqual(run.target, target)
              ? bound(run)
              : Effect.fail(new BoatExecutionError({ code: "target-mismatch" })),
        ),
      );
  const unchanged = (run: BoatRun) =>
    runs
      .get(run.runId)
      .pipe(
        Effect.flatMap((now) =>
          now !== undefined && isDeepStrictEqual(launchState(now), launchState(run))
            ? Effect.void
            : Effect.fail(new BoatExecutionError({ code: "target-mismatch" })),
        ),
      );
  const openMaterial = (run: BoundRun, sealed: string) =>
    open(run, "admission", sealed, envelopeSchema).pipe(
      Effect.flatMap((envelope) =>
        sha256(canonical(Redacted.value(envelope))) === run.admissionDigest
          ? Effect.succeed(envelope)
          : Effect.fail(new BoatExecutionError({ code: "seal-context-mismatch" })),
      ),
    );
  const bearerOf = (run: BoundRun) =>
    Effect.gen(function* () {
      if (run.sealedControl === null)
        return yield* Effect.fail(new BoatExecutionError({ code: "invalid-input" }));
      const opened = yield* open(run, "control", run.sealedControl, controlSchema);
      const stored = Redacted.value(opened);
      return yield* attempt("seal-context-mismatch", () => {
        const parsed = BoatSecret.parse(stored.bearer);
        if (!parsed.ok) throw new Error();
        return parsed.value;
      });
    });
  /**
   * The hosted access each run target was last verified and given, and when (SLNT-1410). Boat's
   * hosted token is stable: asking again answers the same token unless the port is hosted
   * `--public` first, which sealant never does, and a stop and resume keep the URL. So a control
   * connection reuses a recent answer instead of asking Boat twice (the VM's labels, then the
   * hosted cookie: ~200 ms) before every daemon call. Every other caller asks afresh and refreshes
   * the entry. Keyed by the whole target, so another run, attempt or VM never reuses it.
   */
  const hostedAccess = new Map<
    string,
    { readonly hosted: BoatHostedControl; readonly at: number }
  >();
  const hostedOf = (target: BoatExecutionTarget) =>
    Effect.gen(function* () {
      const key = hostedKey(target);
      // A refusal (the VM's labels, Boat's failure) leaves control nothing of this target to reuse.
      const hosted = yield* io(() => transport.host(target), "host-agent").pipe(
        Effect.onError(() => Effect.sync(() => hostedAccess.delete(key))),
      );
      const at = yield* Clock.currentTimeMillis;
      hostedAccess.delete(key);
      hostedAccess.set(key, { hosted, at });
      for (const oldest of hostedAccess.keys()) {
        if (hostedAccess.size <= HOSTED_ACCESS_KEPT) break;
        hostedAccess.delete(oldest);
      }
      return hosted;
    });
  const access = (run: BoundRun) =>
    Effect.gen(function* () {
      const bearer = yield* bearerOf(run);
      // Asked afresh, so launch, recovery and the tunnel each see Boat's answer as it stands now,
      // and control reuses it next.
      const hosted = yield* hostedOf(run.target);
      return { hosted, bearer };
    });
  const controlAccess = (run: BoundRun) =>
    Effect.gen(function* () {
      const bearer = yield* bearerOf(run);
      const now = yield* Clock.currentTimeMillis;
      const recent = hostedAccess.get(hostedKey(run.target));
      const hosted =
        recent !== undefined && now - recent.at >= 0 && now - recent.at < HOSTED_ACCESS_REUSE_MS
          ? recent.hosted
          : yield* hostedOf(run.target);
      return { hosted, bearer };
    });
  const launchSecrets = (run: BoundRun, connection: BoatGuestConnection) =>
    (run.sealedLaunch === null
      ? Effect.succeed([])
      : openMaterial(run, run.sealedLaunch).pipe(
          Effect.map((material) => Object.values(Redacted.value(material).secretEnv)),
          Effect.orElseSucceed(() => []),
        )
    ).pipe(
      Effect.map((values) => [
        connection.bearer.reveal(),
        connection.hosted.cookie.reveal(),
        ...values,
      ]),
    );
  const call: BoatGuestAccessService["call"] = (connection, route, body) =>
    io((signal) => transport.request(connection.hosted, connection.bearer, route, body, signal));
  return BoatGuestAccess.of({
    seal,
    open,
    load,
    loadTarget,
    unchanged,
    openMaterial,
    bearerOf,
    hostedOf,
    access,
    controlAccess,
    launchSecrets,
    call,
  });
});

/** Open assembly for faithful test transports and repositories. */
export const layerNoDeps: Layer.Layer<
  BoatGuestAccess,
  never,
  BoatRunRepo | CredentialCipher | BoatGuestTransportService
> = Layer.effect(BoatGuestAccess, make);

/** Owns its reads of the run; the worker supplies the cipher and the authenticated transport. */
export const layer: Layer.Layer<
  BoatGuestAccess,
  never,
  SealantDB | CredentialCipher | BoatGuestTransportService
> = layerNoDeps.pipe(Layer.provide(BoatRunRepoLayer.layer));
