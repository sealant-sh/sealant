import {
  BoatRunCreateRepo,
  BoatRunCreateRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  type SealantDB,
} from "@sealant/db";
import type { BoatRun } from "@sealant/validators";
import { Effect, Layer, Result, Schema } from "effect";

import { boatSandboxIdSchema } from "../../config.js";
import { BoatAllocationProvider, boatRunMatches } from "../../provider.js";
import { CREATING, absence, notFound, providerReply, traced } from "../shared.js";
import { BoatVmPresence } from "./service.js";

export const make: Effect.Effect<
  BoatVmPresence["Service"],
  never,
  BoatRunRepo | BoatRunCreateRepo | BoatAllocationProvider
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const creates = yield* BoatRunCreateRepo;
  const { api } = yield* BoatAllocationProvider;

  const observe = Effect.fn("sealant.boat.observe_vm")(function* (given: BoatRun) {
    const run = (yield* runs.get(given.runId)) ?? given;
    if (run.absentAt !== null) return absence(run);
    if (run.sandboxId === null) return { kind: "unknown", reason: "no-sandbox" } as const;
    const id = Schema.decodeUnknownResult(boatSandboxIdSchema)(run.sandboxId);
    if (Result.isFailure(id)) return { kind: "unknown", reason: "foreign" } as const;
    const read = yield* traced(
      "observe-sandbox",
      providerReply("observe-sandbox", () => api.get(id.success)),
    ).pipe(Effect.orElseSucceed(() => undefined));
    if (read === undefined) return { kind: "unknown", reason: "unreadable" } as const;
    if (read.ok) {
      if (read.value.id !== id.success || !boatRunMatches(run, read.value))
        return { kind: "unknown", reason: "foreign" } as const;
      const seen = yield* creates.seen(run.runId, id.success, !CREATING.has(read.value.state));
      // Another observer may have committed absence while this read was in flight; it stands.
      return seen.absentAt !== null
        ? absence(seen)
        : ({ kind: "present", sandbox: read.value } as const);
    }
    if (!notFound(read.error))
      return { kind: "unknown", reason: "unreadable", error: read.error } as const;
    // A 404 before Boat ever reported the VM past creation may be Boat not yet able to read it.
    const recorded = yield* creates.recordNotFound(run.runId, id.success);
    return recorded.absentAt !== null
      ? absence(recorded)
      : ({ kind: "unknown", reason: "creating", error: read.error } as const);
  });
  return BoatVmPresence.of({ observe });
});

/** Open assembly for tests that bring their own repositories and provider. */
export const layerNoDeps: Layer.Layer<
  BoatVmPresence,
  never,
  BoatRunRepo | BoatRunCreateRepo | BoatAllocationProvider
> = Layer.effect(BoatVmPresence, make);

/** Owns its repositories; the account's provider is the worker's or the test's. */
export const layer: Layer.Layer<BoatVmPresence, never, SealantDB | BoatAllocationProvider> =
  layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(BoatRunRepoLayer.layer, BoatRunCreateRepoLayer.layer)),
  );
