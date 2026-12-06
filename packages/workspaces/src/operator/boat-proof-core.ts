import { isDeepStrictEqual } from "node:util";

import {
  BoatRunRepo,
  BoatTunnelRepo,
  NativePublicationRepo,
  WorkspaceAttemptRepo,
  WorkspaceRepo,
  WorkspaceBuildJobRepo,
  WorkspaceRuntimeInstanceRepo,
  BoatRunRepoLayer,
  NativePublicationRepoLayer,
  NativePublicationRetentionRepoLayer,
  NativePublicationRetentionRepo,
  WorkspaceBuildJobRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  BoatTunnelRepoLayer,
  WorkspaceAttemptRepoLayer,
  WorkspaceRepoLayer,
  SealantDBLayer,
} from "@sealant/db";
import { boatRunLaunchPhase, boatRunVmPhase } from "@sealant/validators";
import { Effect, Layer, Redacted } from "effect";
import type { SqlError } from "effect/sql/SqlError";

import { BoatSnapshotBuilder } from "../images/boat/builder.js";
import * as BoatNativeCatalogLayer from "../images/boat/catalog/layer.js";
import { BoatNativeCatalog, BoatNativeCatalogTarget } from "../images/boat/catalog/service.js";
import type { BoatApi } from "../runtime/boat/api.js";
import {
  BoatProofError,
  findProofFailure,
  type BoatProofConfig,
  type ProofSession,
  type BoatProofInventory,
} from "./boat-live-check.js";

/** What the proof reads and withdraws through: the run's records and the account's image catalog. */
interface BoatProofInput {
  readonly config: BoatProofConfig;
  readonly builderOwner: string;
  readonly api: BoatApi;
}

/**
 * The proof's services over one database, for the operator process's own runtime: built from the
 * process's arguments (its database, its builder's journals), as a one-shot command's are.
 */
export const boatProofServices = (
  input: BoatProofInput & { readonly databaseUrl: string; readonly journalDirectory: string },
): Layer.Layer<BoatProofServices, SqlError> => {
  const DB = SealantDBLayer.layerFromUrl(Redacted.make(input.databaseUrl));
  const Repos = Layer.mergeAll(
    BoatRunRepoLayer.layer,
    BoatTunnelRepoLayer.layer,
    NativePublicationRepoLayer.layer,
    NativePublicationRetentionRepoLayer.layer,
    WorkspaceAttemptRepoLayer.layer,
    WorkspaceRepoLayer.layer,
    WorkspaceBuildJobRepoLayer.layer,
    WorkspaceRuntimeInstanceRepoLayer.layer,
  ).pipe(Layer.provide(DB));
  const Catalog = BoatNativeCatalogLayer.layer.pipe(
    Layer.provide([
      DB,
      Layer.succeed(BoatNativeCatalogTarget, {
        deploymentId: input.config.deploymentId,
        builder: new BoatSnapshotBuilder({
          api: input.api,
          owner: input.builderOwner,
          journalDirectory: input.journalDirectory,
        }),
      }),
    ]),
  );
  return Layer.merge(Repos, Catalog);
};

/** What {@link boatProofServices} gives the proof. */
export type BoatProofServices =
  | BoatNativeCatalog
  | BoatRunRepo
  | BoatTunnelRepo
  | NativePublicationRepo
  | NativePublicationRetentionRepo
  | WorkspaceAttemptRepo
  | WorkspaceBuildJobRepo
  | WorkspaceRepo
  | WorkspaceRuntimeInstanceRepo;

/** A read of the proof core, typed against the services the operator's runtime provides. */
const runOn = <A, E>(
  effect: Effect.Effect<A, E, BoatProofServices>,
): Effect.Effect<A, E, BoatProofServices> => effect;

/**
 * A separate operator process, without a queue consumer or a guest-launch capability. Each read is
 * an effect on {@link boatProofServices}; the process provides that layer once, under
 * `NodeRuntime.runMain`, and runs each read on its services for the Promise-shaped proof harness.
 */
export const makeBoatProofCore = (input: BoatProofInput) => {
  const publication = (publicationId: string) =>
    Effect.gen(function* () {
      const record = yield* (yield* NativePublicationRepo).get(publicationId);
      if (
        record?.publication === null ||
        record?.publication === undefined ||
        record.ownership.key.deploymentId !== input.config.deploymentId ||
        record.publication.snapshot.owner !== input.builderOwner
      )
        return yield* Effect.fail(new BoatProofError({ phase: "publication-ownership" }));
      return { ownership: record.ownership, publication: record.publication };
    });
  return {
    publication: (session: ProofSession) =>
      runOn(
        Effect.gen(function* () {
          if (session.sealantWorkspaceId === null) return undefined;
          const workspace = yield* (yield* WorkspaceRepo).getWorkspaceById(
            session.sealantWorkspaceId,
          );
          if (workspace?.ownerUserId !== input.config.ownerId)
            return yield* Effect.fail(new BoatProofError({ phase: "owner-mismatch" }));
          if (workspace.latestRunId === null) return undefined;
          const attempt = yield* (yield* WorkspaceAttemptRepo).getAttemptById(
            workspace.latestRunId,
          );
          if (attempt?.ownerUserId !== input.config.ownerId)
            return yield* Effect.fail(new BoatProofError({ phase: "owner-mismatch" }));
          const job = yield* (yield* WorkspaceBuildJobRepo).getLatestJobByRunId(
            workspace.latestRunId,
          );
          if (job?.publicationId == null) return undefined;
          const record = yield* (yield* NativePublicationRepo).get(job.publicationId);
          if (
            record === undefined ||
            record.ownership.key.deploymentId !== input.config.deploymentId ||
            record.ownership.key.scope.kind !== "owner" ||
            record.ownership.key.scope.ownerUserId !== input.config.ownerId
          )
            return yield* Effect.fail(new BoatProofError({ phase: "publication-ownership" }));
          if (["quarantined", "withdrawn", "superseded"].includes(record.state))
            return yield* Effect.fail(new BoatProofError({ phase: "native-build-failed" }));
          return {
            publicationId: record.ownership.publicationId,
            runId: workspace.latestRunId,
            ready: record.state === "ready",
          };
        }),
      ),
    failure: (session: ProofSession) =>
      findProofFailure(session, input.config.ownerId, {
        workspace: (id) =>
          runOn(Effect.flatMap(WorkspaceRepo, (repo) => repo.getWorkspaceById(id))),
        attempt: (id) =>
          runOn(Effect.flatMap(WorkspaceAttemptRepo, (repo) => repo.getAttemptById(id))),
        runtime: (runId) =>
          runOn(
            Effect.flatMap(WorkspaceRuntimeInstanceRepo, (repo) =>
              repo.getRuntimeInstanceByRunId(runId),
            ),
          ),
      }),
    runtime: (session: ProofSession) =>
      runOn(
        Effect.gen(function* () {
          if (session.sealantRunId === null) return undefined;
          const attempt = yield* (yield* WorkspaceAttemptRepo).getAttemptById(session.sealantRunId);
          if (attempt?.ownerUserId !== input.config.ownerId)
            return yield* Effect.fail(new BoatProofError({ phase: "owner-mismatch" }));
          const run = yield* (yield* BoatRunRepo).get(session.sealantRunId);
          if (run?.target == null) return undefined;
          const target = run.target;
          if (target.deploymentId !== input.config.deploymentId)
            return yield* Effect.fail(new BoatProofError({ phase: "deployment-mismatch" }));
          const instance = yield* (yield* WorkspaceRuntimeInstanceRepo).getRuntimeInstanceByRunId(
            target.runId,
          );
          const tunnel = yield* (yield* BoatTunnelRepo).get(target.runId);
          return {
            runId: target.runId,
            sandboxId: target.sandboxId,
            publicationId: target.sourceId,
            resourceSubnet: tunnel?.network?.subnet ?? null,
            ready:
              boatRunVmPhase(run) === "bound" &&
              instance?.adapter === "boat" &&
              instance.resourceId === target.sandboxId &&
              instance.status === "ready" &&
              instance.stopReason === null &&
              boatRunLaunchPhase(run) === "running" &&
              isDeepStrictEqual(tunnel?.binding.target, target) &&
              run.isolation !== null &&
              tunnel?.network !== undefined,
            // Closed means Boat said the VM is gone and every obligation of it was discharged.
            closed:
              instance?.adapter === "boat" &&
              instance.resourceId === target.sandboxId &&
              instance.status === "stopped" &&
              instance.removedAt !== null &&
              tunnel?.released === true &&
              run.absentAt !== null &&
              isDeepStrictEqual(tunnel.binding.target, target),
          };
        }),
      ),
    accountInventory: (inventory: BoatProofInventory) =>
      runOn(
        Effect.gen(function* () {
          const repo = yield* NativePublicationRetentionRepo;
          const retainedSnapshots: { publicationId: string; name: string }[] = [];
          let after: string | undefined;
          for (let page = 0; page < 100; page++) {
            const records = yield* repo.candidates(
              {
                deploymentId: input.config.deploymentId,
                scope: { kind: "owner", ownerUserId: input.config.ownerId },
              },
              200,
              after,
            );
            for (const record of records) {
              const saved = record.publication?.snapshot;
              if (
                record.state !== "ready" ||
                saved?.owner !== input.builderOwner ||
                !inventory.snapshots.includes(saved.identity.name)
              )
                continue;
              const observed = yield* Effect.promise(() =>
                input.api.getSnapshot(saved.identity.name),
              );
              if (!observed.ok || observed.value.status !== "ready") continue;
              const { status: _status, ...identity } = observed.value;
              if (isDeepStrictEqual(identity, saved.identity))
                retainedSnapshots.push({
                  publicationId: record.ownership.publicationId,
                  name: saved.identity.name,
                });
            }
            if (records.length < 200) return { ...inventory, retainedSnapshots };
            after = records.at(-1)?.ownership.publicationId;
          }
          return yield* Effect.fail(
            new BoatProofError({ phase: "publication-inventory-pagination" }),
          );
        }),
      ),
    snapshotName: (id: string) =>
      runOn(
        publication(id).pipe(
          Effect.map((record) => {
            return record.publication.snapshot.identity.name;
          }),
        ),
      ),
    withdraw: (id: string) =>
      runOn(
        Effect.gen(function* () {
          const record = yield* publication(id);
          yield* (yield* BoatNativeCatalog).withdraw(record.ownership);
        }),
      ),
  };
};
