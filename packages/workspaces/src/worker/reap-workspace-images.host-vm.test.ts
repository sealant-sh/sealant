import { mkdir, mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join as joinPath } from "node:path";

import { afterEach, describe, expect, it } from "@effect/vitest";
import {
  WorkspaceRuntimeInstanceRepo,
  type HostVmBaseImageReference,
  type WorkspaceRuntimeInstanceRepoService,
  WorkspaceRuntimeLaunchRepo,
  type WorkspaceRuntimeLaunchRepoService,
  WorkspaceRuntimeRemainsRepo,
  type WorkspaceRuntimeRemainsRepoService,
} from "@sealant/db";
import { fakeService } from "@sealant/db/testing/fake-service";
import { Effect, Layer } from "effect";

import { reapHostVmBaseImagesEffect } from "./reap-workspace-images.js";

const NOW = Date.parse("2026-11-24T12:00:00.000Z");
const HOUR = 60 * 60 * 1000;
const digest = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;
const key = (n: number) => digest(n).replace(":", "-");

interface Host {
  readonly imagesDir: string;
  readonly dataDir: string;
  /** Base image labels of the runner containers Docker has, running or stopped. */
  containers: string[];
  rows: HostVmBaseImageReference[];
  dockerFails: boolean;
}

let root = "";
afterEach(async () => {
  if (root !== "") await rm(root, { recursive: true, force: true });
  root = "";
});

const host = async (): Promise<Host> => {
  root = await mkdtemp(joinPath(tmpdir(), "sealant-host-vm-gc-"));
  const imagesDir = joinPath(root, "images");
  const dataDir = joinPath(root, "data");
  await mkdir(imagesDir);
  await mkdir(dataDir);
  return { imagesDir, dataDir, containers: [], rows: [], dockerFails: false };
};

/** A base disk and its config, built `ageMs` ago. */
const baseDisk = async (h: Host, n: number, ageMs = 2 * HOUR) => {
  for (const name of [`${key(n)}.img`, `${key(n)}.config.json`]) {
    const path = joinPath(h.imagesDir, name);
    await writeFile(path, "x");
    await utimes(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);
  }
};

const dataDisk = async (h: Host, container: string, marker?: string) => {
  await mkdir(joinPath(h.dataDir, container), { recursive: true });
  await writeFile(joinPath(h.dataDir, container, "data.img"), "work");
  if (marker !== undefined) {
    await writeFile(joinPath(h.dataDir, container, "base-image-digest"), `${marker}\n`);
  }
  return joinPath(h.dataDir, container, "data.img");
};

const sweep = (h: Host) =>
  reapHostVmBaseImagesEffect({
    imagesDir: h.imagesDir,
    dataDir: h.dataDir,
    now: NOW,
    commandRunner: async (_command, args) => {
      if (h.dockerFails) throw new Error("Cannot connect to the Docker daemon");
      expect(args.slice(0, 4)).toEqual([
        "ps",
        "-a",
        "--filter",
        "label=sealant.host-vm.base-image",
      ]);
      return { stdout: h.containers.join("\n"), stderr: "" };
    },
  }).pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.succeed(
          WorkspaceRuntimeInstanceRepo,
          fakeService<
            WorkspaceRuntimeInstanceRepoService &
              WorkspaceRuntimeLaunchRepoService &
              WorkspaceRuntimeRemainsRepoService
          >({}),
        ),
        Layer.succeed(
          WorkspaceRuntimeLaunchRepo,
          fakeService<WorkspaceRuntimeLaunchRepoService>({}),
        ),
        Layer.succeed(
          WorkspaceRuntimeRemainsRepo,
          fakeService<WorkspaceRuntimeRemainsRepoService>({
            listHostVmBaseImages: () => Effect.succeed(h.rows),
          }),
        ),
      ),
    ),
  );

const remaining = async (h: Host) => (await readdir(h.imagesDir)).toSorted();

describe("host VM base disk retention", () => {
  it.effect("keeps the base disk of a retained executor whose stopped container was pruned", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      yield* Effect.promise(() => baseDisk(h, 2));
      // Its container is gone (`docker container prune`), its row says it was never removed.
      h.rows = [
        {
          runId: "run_retained",
          dataDiskPath: yield* Effect.promise(() => dataDisk(h, "sealant-vm-run_retained")),
          baseImageDigest: digest(1),
          removed: false,
        },
      ];
      const summary = yield* sweep(h);
      expect(yield* Effect.promise(() => remaining(h))).toEqual([
        `${key(1)}.config.json`,
        `${key(1)}.img`,
      ]);
      expect(summary).toEqual({ kept: 1, deleted: 1, failed: 0 });
    }),
  );

  it.effect("keeps a disk while a removed executor's data disk is still there", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      const dataDiskPath = yield* Effect.promise(() => dataDisk(h, "sealant-vm-run_a"));
      h.rows = [{ runId: "run_a", dataDiskPath, baseImageDigest: digest(1), removed: true }];
      yield* sweep(h);
      expect(yield* Effect.promise(() => remaining(h))).toHaveLength(2);
      // Once that disk is gone too, nothing needs the base disk.
      yield* Effect.promise(() => rm(dataDiskPath));
      yield* sweep(h);
      expect(yield* Effect.promise(() => remaining(h))).toEqual([]);
    }),
  );

  it.effect("keeps what a container, a data disk's marker or a recent build names", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      yield* Effect.promise(() => baseDisk(h, 2));
      yield* Effect.promise(() => baseDisk(h, 3, HOUR / 2));
      yield* Effect.promise(() => baseDisk(h, 4));
      h.containers = [digest(1)];
      yield* Effect.promise(() => dataDisk(h, "sealant-vm-orphan", digest(2)));
      expect(yield* sweep(h)).toEqual({ kept: 3, deleted: 1, failed: 0 });
      expect(yield* Effect.promise(() => remaining(h))).not.toContain(`${key(4)}.img`);
    }),
  );

  it.effect("deletes nothing when Docker cannot say which containers it has", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      h.dockerFails = true;
      expect(yield* Effect.flip(sweep(h))).toMatchObject({
        message: expect.stringMatching(/Docker daemon/),
      });
      expect(yield* Effect.promise(() => remaining(h))).toHaveLength(2);
    }),
  );
});

describe("host VM base disk retention · its data directory", () => {
  it.effect("deletes nothing when the data directory itself is gone", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      yield* Effect.promise(() => rm(h.dataDir, { recursive: true }));
      expect(yield* Effect.flip(sweep(h))).toMatchObject({
        message: expect.stringMatching(/ENOENT/),
      });
      expect(yield* Effect.promise(() => remaining(h))).toHaveLength(2);
    }),
  );

  it.effect("passes over a stray file beside the runners' directories", () =>
    Effect.gen(function* () {
      const h = yield* Effect.promise(() => host());
      yield* Effect.promise(() => baseDisk(h, 1));
      yield* Effect.promise(() => writeFile(joinPath(h.dataDir, "README"), "not a runner"));
      yield* Effect.promise(() => dataDisk(h, "sealant-vm-a", digest(1)));
      expect(yield* sweep(h)).toEqual({ kept: 1, deleted: 0, failed: 0 });
    }),
  );
});
