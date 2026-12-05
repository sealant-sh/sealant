import {
  BoatRunCreateRepo,
  BoatRunCreateRepoLayer,
  BoatRunRepo,
  BoatRunRepoLayer,
  type SealantDB,
} from "@sealant/db";
import { boatRunVmPhase, type BoatRunInput } from "@sealant/validators";
import { Effect, Layer, Schema } from "effect";

import { BoatOwnership, boatSnapshotNameSchema } from "../../config.js";
import { boatLaunchDiagnostic } from "../../launch-diagnostics.js";
import { BoatAllocationProvider, boatRunMatches } from "../../provider.js";
import {
  BOAT_CREATE_REPLAY_WINDOW_MS,
  BoatAllocationError,
  attempt,
  firstCreateRejected,
  loadRun,
  ownedBy,
  provider,
  providerReply,
  replayRejected,
  traced,
  uncertainCreate,
} from "../shared.js";
import { BoatVmCreate } from "./service.js";

export const make: Effect.Effect<
  BoatVmCreate["Service"],
  never,
  BoatRunRepo | BoatRunCreateRepo | BoatAllocationProvider
> = Effect.gen(function* () {
  const runs = yield* BoatRunRepo;
  const creates = yield* BoatRunCreateRepo;
  const account = yield* BoatAllocationProvider;
  const { api } = account;
  const ours = ownedBy(account);

  /**
   * Resolves the run's create to a VM on record, and returns the run. `launch`: the launch that
   * may issue create; without it create is never issued for the first time.
   */
  const resolve = Effect.fn("sealant.boat.resolve_create")(function* (
    runId: string,
    launch: BoatRunInput | undefined,
  ) {
    const run = yield* loadRun(runs, runId);
    if (!ours(run)) return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
    const phase = boatRunVmPhase(run);
    const unresolved = run.heldReason === "create-unresolved";
    if (["held", "deleting", "deleted"].includes(phase) && !unresolved)
      return yield* Effect.fail(new BoatAllocationError({ code: "allocation-held" }));
    if (phase === "reserved" && !(yield* runs.isActive(runId))) {
      yield* creates.hold(runId, "run-stopped");
      return yield* Effect.fail(new BoatAllocationError({ code: "allocation-held" }));
    }
    if (phase !== "reserved" && phase !== "issued" && !unresolved) return run;
    const ownership = yield* attempt(() => {
      const parsed = BoatOwnership.parse({
        deploymentId: run.deploymentId,
        workspaceId: run.workspaceId,
        runId: run.runId,
        runtimeInstanceId: run.runId,
        launchAttemptId: run.launchAttemptId,
        sourceId: run.publicationId,
      });
      if (!parsed.ok) throw new Error();
      return parsed.value;
    });
    // The same request every time: the key, the labels and the snapshot frozen on the row.
    const from = yield* attempt(() =>
      Schema.decodeUnknownSync(boatSnapshotNameSchema)(run.snapshotName),
    );
    const create = () =>
      api.create({
        idempotencyKey: run.idempotencyKey,
        ownership,
        lifetime: { kind: "production-session" },
        from,
      });
    if (phase === "reserved") {
      // Only its launch issues a run's create: a sweep has no launch to make a VM for.
      if (launch === undefined)
        return yield* Effect.fail(new BoatAllocationError({ code: "allocation-pending" }));
      const expected = launch.publication.snapshot.identity;
      const snapshot = yield* traced(
        "read-source",
        provider("read-source", () => api.getSnapshot(expected.name)),
      );
      if (
        snapshot.status !== "ready" ||
        snapshot.name !== expected.name ||
        snapshot.sourceSandboxId !== expected.sourceSandboxId ||
        snapshot.createdAt !== expected.createdAt ||
        snapshot.snapshotId !== expected.snapshotId
      )
        return yield* Effect.fail(new BoatAllocationError({ code: "source-mismatch" }));
      // Only the winner of this statement may issue create. Redelivery after it only discovers.
      yield* creates.issueCreate(runId);
      const reply = yield* traced("create", providerReply("create", create)).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (reply === undefined || !reply.ok) {
        const diagnostic =
          reply === undefined ? uncertainCreate : boatLaunchDiagnostic(reply.error, "create");
        // A definite refusal of the only create sent under this key: Boat holds no VM for it.
        // Recorded now, because a replay's refusal could not prove it. Unless a sweep marked a
        // replay first (the run was stopped, or this launch's lease lapsed, while create was out):
        // that replay may make the VM once Boat releases the key, and the run stays tracked.
        if (reply !== undefined && firstCreateRejected(reply.error)) {
          yield* creates.recordFirstCreateRefused(runId);
          return yield* Effect.fail(
            new BoatAllocationError({ code: "provider-unavailable", diagnostic }),
          );
        }
        // Boat may have accepted it (a lost reply, a 5xx). The launch keeps its row: its next
        // attempt finds the VM by label, or replays under the same key, and continues.
        return yield* Effect.fail(
          new BoatAllocationError({ code: "allocation-pending", diagnostic }),
        );
      }
      if (!boatRunMatches(run, reply.value))
        return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
      return yield* creates.adopt(runId, reply.value.id);
    }
    const discovered = yield* traced(
      "discover",
      Effect.tryPromise({
        try: () => api.discover(ownership),
        catch: (error) =>
          new BoatAllocationError({
            code: "provider-unavailable",
            diagnostic: boatLaunchDiagnostic(error, "discover"),
          }),
      }),
    );
    if (discovered.kind === "conflict") {
      const conflictingSandboxes = [
        ...new Set(
          discovered.matches
            .filter((sandbox) => boatRunMatches(run, sandbox))
            .map((sandbox) => sandbox.id),
        ),
      ];
      if (conflictingSandboxes.length < 2 || conflictingSandboxes.length > 200)
        return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
      if (phase === "issued")
        yield* creates.hold(runId, "allocation-conflict", conflictingSandboxes);
      return yield* Effect.fail(new BoatAllocationError({ code: "allocation-held" }));
    }
    if (discovered.kind === "unknown" && discovered.reason === "inventory-unavailable")
      return yield* Effect.fail(
        new BoatAllocationError({
          code: "provider-unavailable",
          diagnostic: boatLaunchDiagnostic(discovered.error, "discover"),
        }),
      );
    let sandbox = discovered.kind === "found" ? discovered.sandbox : undefined;
    if (sandbox === undefined) {
      // Boat keeps an idempotency key for 24 hours. Past that, a replay could create a second VM
      // beside one it accepted earlier, and a refusal proves nothing about that one. Only label
      // discovery is safe then; with nothing found the outcome stays unknown, surfaced as held
      // for an operator, whose exit is the owner's discard. The age is the database's: issued by
      // its `now()`, read against its `now()`, so a worker's clock cannot stretch the window, and
      // an issue time in the future (which the table refuses) never allows a replay.
      const age = yield* runs.createAgeMs(runId);
      if (age === undefined || age < 0 || age >= BOAT_CREATE_REPLAY_WINDOW_MS) {
        if (phase === "issued") yield* creates.hold(runId, "create-unresolved");
        return yield* Effect.fail(
          new BoatAllocationError({
            code: "allocation-held",
            diagnostic: {
              step: "discover",
              errorClass: "BoatAllocationError",
              code: "allocation-held",
            },
          }),
        );
      }
      // No VM carries this launch's labels: its create reply was lost, Boat has not listed it
      // yet, or create was never sent. Replay create under the same idempotency key. Boat answers
      // with the VM it already accepted for that key, or creates it now; either way sealant ends
      // with a positive identity, never an inference from an empty list or elapsed time.
      // The replay is marked on the row before it is sent, and only on a row not yet absent: a
      // refusal of the first create recorded meanwhile stops it, and once marked that refusal no
      // longer records absence. Whichever commits first wins, so the run is never recorded absent
      // while a replay may make its VM.
      const marked = yield* creates.markReplay(runId);
      if (marked.absentAt !== null)
        return yield* Effect.fail(
          new BoatAllocationError({
            code: "allocation-held",
            diagnostic: {
              step: "create",
              errorClass: "BoatAllocationError",
              code: "allocation-held",
            },
          }),
        );
      const replay = yield* traced("create", providerReply("create", create)).pipe(
        Effect.orElseSucceed(() => undefined),
      );
      if (
        phase === "issued" &&
        replay !== undefined &&
        !replay.ok &&
        replayRejected(replay.error)
      ) {
        // A definite refusal of this key: an earlier acceptance would have been replayed, so
        // Boat holds no VM for the launch.
        yield* creates.recordNeverCreated(runId);
        return yield* Effect.fail(
          new BoatAllocationError({
            code: "allocation-held",
            diagnostic: boatLaunchDiagnostic(replay.error, "create"),
          }),
        );
      }
      if (replay === undefined || !replay.ok)
        return yield* Effect.fail(
          new BoatAllocationError({
            code: "allocation-pending",
            diagnostic:
              replay === undefined ? uncertainCreate : boatLaunchDiagnostic(replay.error, "create"),
          }),
        );
      sandbox = replay.value;
    }
    if (!boatRunMatches(run, sandbox))
      return yield* Effect.fail(new BoatAllocationError({ code: "target-mismatch" }));
    return yield* creates.adopt(runId, sandbox.id);
  });
  return BoatVmCreate.of({ resolve });
});

/** Open assembly for tests that bring their own repositories and provider. */
export const layerNoDeps: Layer.Layer<
  BoatVmCreate,
  never,
  BoatRunRepo | BoatRunCreateRepo | BoatAllocationProvider
> = Layer.effect(BoatVmCreate, make);

/** Owns its repositories; the account's provider is the worker's or the test's. */
export const layer: Layer.Layer<BoatVmCreate, never, SealantDB | BoatAllocationProvider> =
  layerNoDeps.pipe(
    Layer.provide(Layer.mergeAll(BoatRunRepoLayer.layer, BoatRunCreateRepoLayer.layer)),
  );
