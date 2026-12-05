import { describe, expect, expectTypeOf, it } from "@effect/vitest";
import {
  type DB,
  type PublishedWorkspaceImage,
  SealantDB,
  type WorkspaceBuildJobRepo,
  type WorkspaceRepo,
  type WorkspaceRuntimeInstanceRepo,
  type WorkspaceBuildJob,
  WorkspaceBuildJobRepoLayer,
  WorkspaceRuntimeInstanceRepoLayer,
  WorkspaceRepoLayer,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { Effect, Layer } from "effect";
// vi.mock is hoisted only when vi comes from vitest itself.
import { vi } from "vitest";

import type { RegistryClient } from "../registry/client.js";
import {
  type ReapWorkspaceImagesOptions,
  reapWorkspaceImagesEffect,
} from "./reap-workspace-images.js";

const hoursAgo = (hours: number): Date => new Date(Date.UTC(2026, 8, 12, 12 - hours));

const image = (overrides: {
  readonly digest: string;
  readonly jobId?: string;
  readonly runId?: string;
  readonly planHash?: string;
  readonly publishedAt?: Date;
  readonly publishedReference?: string;
  readonly repository?: string;
}): PublishedWorkspaceImage => ({
  jobId: overrides.jobId ?? `job-${overrides.digest}`,
  runId: overrides.runId ?? null,
  registryId: "default",
  publication: {
    kind: "oci",
    publicationId: `job-${overrides.digest}`,
    image: {
      repository: overrides.repository ?? "wt-legacy",
      tag: "test",
      reference: overrides.publishedReference ?? "sealant-workspace-arch:plan-000000000000",
      digestReference: `wt-legacy@${overrides.digest}`,
      digest: overrides.digest,
    },
    evidence: overrides.planHash === undefined ? {} : { planHash: overrides.planHash },
  },
  publishedAt: overrides.publishedAt ?? hoursAgo(1),
});

// Newest first, as the repository returns them.
const published: Array<PublishedWorkspaceImage> = [
  // Plan A, newest publish: the reuse target for plan A.
  image({ digest: "sha256:a2", planHash: "planA", runId: "run-live", publishedAt: hoursAgo(1) }),
  // Plan B, newest: retained (second distinct plan).
  image({ digest: "sha256:b1", planHash: "planB", publishedAt: hoursAgo(2) }),
  // Plan C, newest: retained (third distinct plan).
  image({ digest: "sha256:c1", planHash: "planC", publishedAt: hoursAgo(3) }),
  // Plan A, older publish: superseded by a2, no live workspace → candidate.
  image({ digest: "sha256:a1", planHash: "planA", runId: "run-stopped", publishedAt: hoursAgo(4) }),
  // Plan D: fourth distinct plan, beyond the retained three → candidate, unless a run needs it.
  image({ digest: "sha256:d1", planHash: "planD", runId: "run-running", publishedAt: hoursAgo(5) }),
  // Legacy publish without a plan hash, registry-style reference → candidate under its own repo.
  image({
    digest: "sha256:e1",
    publishedReference: "127.0.0.1:5000/wt-old/name:sdk-abc",
    repository: "wt-old/name",
    publishedAt: hoursAgo(6),
  }),
  // The same digest published twice: deleted once.
  image({ digest: "sha256:e1", jobId: "job-e1-again", publishedAt: hoursAgo(7) }),
];

vi.mock("@sealant/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@sealant/db")>();
  const effect = await import("effect");
  // The factory runs hoisted above this file's imports, so it imports what it uses itself.
  const { fakeService: fake } = await import("@sealant/db/testing/fake-service");
  const { buildJobRow, runtimeInstanceRow, workspaceRow } =
    await import("@sealant/db/testing/rows");
  const jobByRun = new Map<string, WorkspaceBuildJob>([
    ["run-live", buildJobRow({ runId: "run-live", publishedDigest: "sha256:a2" })],
    ["run-running", buildJobRow({ runId: "run-running", publishedDigest: "sha256:d1" })],
    ["run-stopped", buildJobRow({ runId: "run-stopped", publishedDigest: "sha256:a1" })],
  ]);
  return {
    ...actual,
    WorkspaceRepoLayer: {
      ...actual.WorkspaceRepoLayer,
      layer: effect.Layer.succeed(
        actual.WorkspaceRepo,
        fake({
          listWorkspaces: (input) => {
            expect(input?.statuses).toEqual(["queued", "running", "ready"]);
            return effect.Effect.succeed([
              workspaceRow({ id: "ws-live", status: "ready", latestRunId: "run-live" }),
              workspaceRow({ id: "ws-queued", status: "queued", latestRunId: null }),
            ]);
          },
        }),
      ),
    },
    WorkspaceRuntimeInstanceRepoLayer: {
      ...actual.WorkspaceRuntimeInstanceRepoLayer,
      layer: effect.Layer.succeed(
        actual.WorkspaceRuntimeInstanceRepo,
        fake({
          listRunningInstances: () =>
            effect.Effect.succeed([runtimeInstanceRow({ runId: "run-running", status: "ready" })]),
        }),
      ),
    },
    WorkspaceBuildJobRepoLayer: {
      ...actual.WorkspaceBuildJobRepoLayer,
      layer: effect.Layer.succeed(
        actual.WorkspaceBuildJobRepo,
        fake({
          listPublishedImages: () => effect.Effect.succeed(published),
          listLatestJobsByRunIds: (runIds: readonly string[]) =>
            effect.Effect.succeed(
              new Map(
                runIds.flatMap((id) => {
                  const job = jobByRun.get(id);
                  return job === undefined ? [] : [[id, job] as const];
                }),
              ),
            ),
        }),
      ),
    },
  };
});

const store = (
  respond: (input: { repository: string; digest: string }) => "deleted" | "missing" | "in-use",
) => {
  const deleteImage = vi.fn(async (input: { repository: string; digest: string }) =>
    respond(input),
  );
  return { deleteImage, registryClient: fakeService<RegistryClient>({ deleteImage }) };
};

/** One pass over the repositories `vi.mock` above stands in for, as the worker's graph provides them. */
const reapWorkspaceImages = (options: ReapWorkspaceImagesOptions) =>
  reapWorkspaceImagesEffect(options).pipe(
    Effect.provide(
      Layer.mergeAll(
        WorkspaceRepoLayer.layer,
        WorkspaceRuntimeInstanceRepoLayer.layer,
        WorkspaceBuildJobRepoLayer.layer,
      ).pipe(
        // The mocked repositories read nothing of it.
        Layer.provide(Layer.succeed(SealantDB, fakeService<DB>({}))),
      ),
    ),
  );

describe("reapWorkspaceImages", () => {
  it("runs on the repositories in context, never on a database handle of its own", () => {
    // The worker yields these from its one graph; a pass that rebuilt them over a captured `DB`
    // (a pool per pass, outside the worker's observers) would need `SealantDB` here.
    expectTypeOf<Effect.Services<ReturnType<typeof reapWorkspaceImagesEffect>>>().toEqualTypeOf<
      WorkspaceRepo | WorkspaceRuntimeInstanceRepo | WorkspaceBuildJobRepo
    >();
  });

  // The fixtures are hours old; the default 7-day floor would keep all of them.
  const now = hoursAgo(0).getTime();
  const noAgeFloor = { now, minAgeMs: 0 };

  it.effect("keeps live-run and retained-plan images and deletes the rest once each", () =>
    Effect.gen(function* () {
      const { deleteImage, registryClient } = store(() => "deleted");

      const summary = yield* reapWorkspaceImages({
        registryClient,
        retainedPlans: 3,
        ...noAgeFloor,
      });

      expect(deleteImage.mock.calls.map(([input]) => input)).toEqual([
        { repository: "sealant-workspace-arch", digest: "sha256:a1" },
        { repository: "wt-old/name", digest: "sha256:e1" },
      ]);
      // a2 (live + plan A), b1, c1 (retained plans), d1 (running instance).
      expect(summary).toEqual({
        kept: 4,
        deleted: 2,
        inUse: 0,
        missing: 0,
        failed: 0,
        deferred: 0,
      });
    }),
  );

  it.effect("honours the retained-plan count", () =>
    Effect.gen(function* () {
      const { deleteImage, registryClient } = store(() => "deleted");

      yield* reapWorkspaceImages({
        registryClient,
        retainedPlans: 1,
        ...noAgeFloor,
      });

      expect(deleteImage.mock.calls.map(([input]) => input.digest)).toEqual([
        "sha256:b1",
        "sha256:c1",
        "sha256:a1",
        "sha256:e1",
      ]);
    }),
  );

  it.effect(
    "counts in-use and missing outcomes, survives a store failure, and defers beyond the per-tick cap",
    () =>
      Effect.gen(function* () {
        const deleteImage = vi.fn(async (input: { digest: string }) => {
          if (input.digest === "sha256:b1") return "in-use" as const;
          if (input.digest === "sha256:c1") return "missing" as const;
          if (input.digest === "sha256:a1") throw new Error("daemon hiccup");
          return "deleted" as const;
        });
        const registryClient = fakeService<RegistryClient>({ deleteImage });

        const summary = yield* reapWorkspaceImages({
          registryClient,
          retainedPlans: 0,
          maxDeletesPerTick: 3,
          ...noAgeFloor,
        });

        expect(deleteImage).toHaveBeenCalledTimes(3);
        expect(summary).toEqual({
          kept: 2,
          deleted: 0,
          inUse: 1,
          missing: 1,
          failed: 1,
          deferred: 1,
        });
      }),
  );

  it.effect(
    "never deletes an image published within the minimum age, whatever the plan count",
    () =>
      Effect.gen(function* () {
        const { deleteImage, registryClient } = store(() => "deleted");

        // Floor at 4.5 h: a1 (4 h) and everything newer survive; d1 (5 h) and e1 (6 h) go.
        yield* reapWorkspaceImages({
          registryClient,
          retainedPlans: 0,
          now,
          minAgeMs: 4.5 * 60 * 60 * 1000,
        });

        expect(deleteImage.mock.calls.map(([input]) => input.digest)).toEqual(["sha256:e1"]);
      }),
  );

  it.effect("keeps everything from the last week by default", () =>
    Effect.gen(function* () {
      const { deleteImage, registryClient } = store(() => "deleted");

      const summary = yield* reapWorkspaceImages({ registryClient, now });

      expect(deleteImage).not.toHaveBeenCalled();
      expect(summary.deleted).toBe(0);
    }),
  );
});
