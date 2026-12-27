/**
 * A capture session that holds repositories (sealantd ADR-0016), through sealant's Docker adapter and
 * a real daemon over an in-memory session channel:
 *
 * 1. **A multi-repository project.** `/workspace/repo` is a plain directory and `/workspace/repo/api`
 *    a repository of its own. A repository cloned at `/workspace/repos/web` while the session runs is
 *    adopted by a re-plan, a path that holds no repository is reported for itself alone, and each root
 *    is saved under its own worktree id. The next executor gets all of it back.
 * 2. **No repositories.** The main root is a Git repository and every answer is as before.
 *
 * It proves the plan contract sealant publishes (`@sealant/api-contracts/capture-plan`) is the one the
 * daemon reads, and that the daemon's per-repository answers reach `SealantSession` whole. The image is
 * `SEALANT_CAPTURE_REPOSITORIES_E2E_IMAGE`, default `sealant-workspace-fedora:latest`. Run with:
 *   pnpm --filter @sealant/workspaces test:e2e src/sealantd/capture-repositories.e2e.ts
 */
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schedule, Schema } from "effect";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  startCaptureChannel,
  type CaptureChannel,
  type CaptureChannelRepository,
} from "../runtime/capture-channel.fixture.js";
import { DockerRuntimeAdapter, parseRuntimeAdapterLaunchInput } from "../runtime/index.js";
import { inspectLocalPublishedImage } from "../runtime/local-image.e2e-support.js";
import { promisedAdapter } from "../runtime/runtime-adapter.fixture.js";
import {
  captureFlushAnswer,
  captureStatusAnswer,
  type CaptureObservationRecorder,
} from "../worker/capture-drain.js";
import { assertImageRequirement, docker, isImagePresent } from "./boot.js";
import * as SealantRuntimeLayer from "./runtime/layer.js";
import { SealantRuntime, type SealantSession } from "./runtime/service.js";
import { sealantTargetForDockerContainer } from "./target.js";

const IMAGE_REF =
  process.env["SEALANT_CAPTURE_REPOSITORIES_E2E_IMAGE"] ?? "sealant-workspace-fedora:latest";
const TOKEN = "capture-repositories-e2e-token";
const MAIN = "wt_main";
/** Only an executor its plan names can seal its chains, and so complete a final flush. */
const LAUNCH_ID = "launch-1";
const REPO = "/workspace/repo";

const imageAvailable = await isImagePresent(IMAGE_REF);
assertImageRequirement(imageAvailable, process.env["SEALANT_E2E_REQUIRE_IMAGE"] === "1");

const containers = new Set<string>();
const channels = new Set<CaptureChannel>();
let secretEnvDir = "";

const adapter = promisedAdapter(
  new DockerRuntimeAdapter({
    autoRemove: false,
    containerNamePrefix: "sealant-repositories-e2e",
    runtimeCatalogLoader: async () => ({ defaultRuntime: "runc", runtimes: new Set(["runc"]) }),
    workspaceNetwork: "host",
  }),
);

const openChannel = async (): Promise<CaptureChannel> => {
  const channel = await startCaptureChannel({
    token: TOKEN,
    worktreeId: MAIN,
    executor: LAUNCH_ID,
  });
  channels.add(channel);
  return channel;
};

const launch = async (channel: CaptureChannel): Promise<string> => {
  const launched = await adapter.launch(
    parseRuntimeAdapterLaunchInput({
      blueprint: {
        version: "1",
        sources: {
          workspace: { kind: "capture", endpoint: channel.endpoint, worktreeId: MAIN },
          inputs: [],
          mounts: [],
        },
        harness: { id: "opencode" },
        lifecycle: { setup: [], startup: { steps: [], foreground: { kind: "harness" } } },
        runtime: {
          env: { SEALANT_FOREGROUND_COMMAND: "sleep infinity" },
          network: { outbound: true },
        },
        target: { os: { family: "fedora" }, runtime: { family: "docker" } },
      },
      publication: {
        kind: "oci",
        publicationId: "fixture-publication",
        image: await inspectLocalPublishedImage({
          repository: "sealant-workspace-fedora",
          tag: "latest",
          reference: IMAGE_REF,
        }),
        evidence: {},
      },
      runId: `repositories-e2e-${randomUUID()}`,
      launchId: LAUNCH_ID,
      secretEnvDir,
      secretEnv: { SEALANT_CAPTURE_TOKEN: TOKEN },
    }),
  );
  containers.add(launched.resourceId);
  return launched.resourceId;
};

const remove = async (containerId: string): Promise<void> => {
  await docker(["rm", "-f", containerId]);
  containers.delete(containerId);
};

const sh = (containerId: string, ...lines: readonly string[]): Promise<string> =>
  docker(["exec", containerId, "sh", "-c", ["set -e", ...lines].join("\n")]);

/** Runs git as someone, so a commit needs no configuration in the image. */
const GIT = "git -c user.name=t -c user.email=t@t";

const withDaemon = <A, E>(
  containerId: string,
  use: (session: SealantSession) => Effect.Effect<A, E>,
): Promise<A> =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const runtime = yield* SealantRuntime;
        return yield* use(yield* runtime.connect(sealantTargetForDockerContainer(containerId)));
      }),
    ).pipe(Effect.provide(SealantRuntimeLayer.layer)),
  );

/** No drain record here: every answer counts as recorded. */
const unrecorded: CaptureObservationRecorder = {
  open: Effect.succeed({ token: "e2e" }),
  record: () => Effect.succeed(true),
  close: () => Effect.void,
  end: () => Effect.void,
};

/** The git section of a registered manifest: a plain root's names nothing. */
const gitSection = (head: { readonly manifest: unknown } | undefined) =>
  Schema.decodeUnknownSync(
    Schema.Struct({
      sections: Schema.Struct({
        git: Schema.Struct({
          packs: Schema.Array(Schema.Unknown),
          refs: Schema.Record(Schema.String, Schema.String),
          head: Schema.String,
        }),
      }),
    }),
  )(head?.manifest).sections.git;

beforeAll(async () => {
  if (!imageAvailable) return;
  secretEnvDir = await mkdtemp(join(tmpdir(), "sealant-repositories-secrets-"));
  await chmod(secretEnvDir, 0o700);
  await writeFile(
    join(secretEnvDir, "env.json"),
    JSON.stringify({ SEALANT_CAPTURE_TOKEN: TOKEN }),
    { mode: 0o600 },
  );
});

afterEach(async () => {
  await Promise.all(Array.from(containers, remove));
  await Promise.all(Array.from(channels, (channel) => channel.close()));
  channels.clear();
});

afterAll(async () => {
  if (secretEnvDir !== "") await rm(secretEnvDir, { recursive: true, force: true });
});

describe.skipIf(!imageAvailable)("a capture session that holds repositories", () => {
  it("saves a plain main root and each repository on its own, and restores them all", async () => {
    const channel = await openChannel();
    const api: CaptureChannelRepository = {
      name: "api",
      path: `${REPO}/api`,
      worktreeId: "wt_api",
      existing: "materialise",
      remotes: [{ name: "origin", url: "https://example.invalid/acme/api.git" }],
      head: undefined,
      epoch: 1,
    };
    channel.state.repositories = [api];

    const first = await launch(channel);
    expect(
      await sh(
        first,
        `test ! -e ${REPO}/.git && echo plain`,
        `git -C ${api.path} remote get-url origin`,
      ),
    ).toBe("plain\nhttps://example.invalid/acme/api.git");

    // Work in both, then two paths added while the session runs: a clone, and one that is no
    // repository.
    const web: CaptureChannelRepository = {
      name: "web",
      path: "/workspace/repos/web",
      worktreeId: "wt_web",
      existing: "adopt",
      head: undefined,
      epoch: 1,
    };
    const notes: CaptureChannelRepository = {
      name: "notes",
      path: `${REPO}/notes`,
      worktreeId: "wt_notes",
      existing: "adopt",
      head: undefined,
      epoch: 1,
    };
    const commit = await sh(
      first,
      `echo note > ${REPO}/AGENTS.md`,
      `cd ${api.path} && echo api > main.ts && git add -A && ${GIT} commit -qm work`,
      `mkdir -p ${web.path} && cd ${web.path} && git init -q -b main && echo web > index.html`,
      `git add -A && ${GIT} commit -qm one`,
      `mkdir -p ${notes.path} && echo todo > ${notes.path}/todo.txt`,
      `git -C ${api.path} rev-parse HEAD`,
    );
    channel.state.repositories = [api, web, notes];

    const replanned = await withDaemon(first, (session) => session.captureReplan());
    expect(replanned.worktreeId).toBe(MAIN);
    expect(replanned.repositories).toMatchObject([
      { name: "api", worktreeId: "wt_api", outcome: "unchanged" },
      { name: "web", path: web.path, worktreeId: "wt_web", epoch: 1, outcome: "adopted" },
      { name: "notes", outcome: "failed", errorCode: "not_a_repository" },
    ]);

    const flushed = await withDaemon(first, (session) => session.captureFlush({ kind: "suspend" }));
    expect(flushed).toMatchObject({ worktreeId: MAIN, pending: 0 });
    expect(flushed.roots?.map(({ name, path, status }) => [name, path, status.worktreeId])).toEqual(
      [
        ["", REPO, MAIN],
        ["api", api.path, "wt_api"],
        ["web", web.path, "wt_web"],
        ["notes", notes.path, "wt_notes"],
      ],
    );
    expect(flushed.roots?.at(-1)?.status.incompleteReason).toBe("not_a_repository");

    // Each chain is under its own worktree id, and the main root's captures name no git at all.
    expect(gitSection(channel.state.head)).toEqual({ packs: [], refs: {}, head: "" });
    expect(Object.values(gitSection(api.head).refs)).toContain(commit);
    expect(web.head).toBeDefined();
    expect(notes.head).toBeUndefined();

    // The executor ends. `complete` needs every root, each sealed in its own chain, and the path that
    // is no repository holds nothing back. The FINAL's sweep closes the connection that carried it,
    // and a status read right after can still say `in-progress`: read on, as the drain does.
    const target = sealantTargetForDockerContainer(first);
    const ended = await Effect.runPromise(
      captureFlushAnswer(
        target,
        { kind: "final", deadlineMs: 40_000, graceMs: 2_000 },
        { recorder: unrecorded, roundTripTimeoutMs: 60_000 },
      ).pipe(
        Effect.flatMap((answer) =>
          answer.incompleteReason === "in-progress"
            ? captureStatusAnswer(target, unrecorded, 60_000).pipe(
                Effect.repeat({
                  schedule: Schedule.spaced("250 millis"),
                  times: 200,
                  while: (status) => status.incompleteReason === "in-progress",
                }),
              )
            : Effect.succeed(answer),
        ),
        Effect.provide(SealantRuntimeLayer.layer),
      ),
    );
    expect(ended).toMatchObject({ pending: 0, complete: true });
    expect(ended.roots?.slice(0, 3).map(({ status }) => status.complete)).toEqual([
      true,
      true,
      true,
    ]);
    await remove(first);

    channel.state.repositories = [api, { ...web, existing: "materialise" }];
    channel.state.epoch = 2;
    api.epoch = 2;
    const second = await launch(channel);
    expect(
      await sh(
        second,
        `test ! -e ${REPO}/.git && echo plain`,
        // What stood where no repository was is the main root's, so it was saved too.
        `cat ${REPO}/AGENTS.md ${REPO}/notes/todo.txt ${api.path}/main.ts ${web.path}/index.html`,
        `git -C ${api.path} rev-parse HEAD`,
      ),
    ).toBe(["plain", "note", "todo", "api", "web", commit].join("\n"));
    expect(channel.state.errors).toEqual([]);
  }, 300_000);

  it("captures the main root alone, as before, when the plan names no repositories", async () => {
    const channel = await openChannel();
    const only = await launch(channel);
    expect(
      await sh(only, `test -d ${REPO}/.git && echo repository`, `echo a > ${REPO}/a.txt`),
    ).toBe("repository");
    const flushed = await withDaemon(only, (session) => session.captureFlush({ kind: "suspend" }));
    expect(flushed).toMatchObject({ worktreeId: MAIN, pending: 0 });
    expect("roots" in flushed).toBe(false);
    const replanned = await withDaemon(only, (session) => session.captureReplan());
    expect("repositories" in replanned).toBe(false);
    expect(channel.state.errors).toEqual([]);
  }, 240_000);
});
